'use strict';

/* Background page: dictionary and translation lookups, word forms, updating saved words, audio,
   the toolbar badge, review reminders. */

const WIKI_HEADERS = { 'Api-User-Agent': 'Wover/1.0 (Firefox extension; word lookups)' };
const CACHE_MAX = 200;
const SCHEMA = 3;          // 2: words keyed by language, w:<lang>:<word>; 3: words know their translation's language
const cache = new Map();   // lookup results, oldest first
let index = null;          // saved words and their forms (Wover.newIndex), shared with content scripts
let googleBlockedUntil = 0; // skip Google for a while after it refuses a request
let currentAudio = null;
let wordsTimer = 0;
let job = null;            // the word update running now: { keys, next, stopped, status }
const parser = new DOMParser();

/* ---------- events ---------- */

browser.runtime.onMessage.addListener((msg) => {
  switch (msg && msg.type) {
    case 'lookup': return lookup(msg.text, msg.pageLang, msg.lang);
    case 'translate': return translateText(msg.text, msg.lang);
    case 'play': return play(msg.url);
    case 'index': return getIndex();
    case 'open-dashboard': return openDashboard(msg.hash);
    case 'upgrade-words':
      upgradeWords(Array.isArray(msg.keys) ? msg.keys : null);
      return Promise.resolve(true);
    case 'stop-upgrade':
      if (job) job.stopped = true;
      return Promise.resolve(true);
    default: return undefined;
  }
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  let wordsChanged = false;
  for (const [key, { newValue, oldValue }] of Object.entries(changes)) {
    if (key === 'settings') {
      cache.clear();
      scheduleReview();
    }
    if (!key.startsWith('w:')) continue;
    wordsChanged = true;
    if (!index) continue;
    if (newValue) {
      if (oldValue) Wover.unindexWord(index, oldValue, true); // its forms may have changed
      Wover.indexWord(index, newValue);
    }
    // Removing a key a word was moved away from must not forget the word.
    else if (oldValue && key === Wover.keyOfEntry(oldValue)) Wover.unindexWord(index, oldValue);
  }
  if (wordsChanged) {
    clearTimeout(wordsTimer);
    wordsTimer = setTimeout(() => {
      updateBadge();
      scheduleReview();
    }, 500);
  }
});

browser.runtime.onInstalled.addListener(async ({ reason }) => {
  const { settings, meta } = await browser.storage.local.get(['settings', 'meta']);
  if (!settings) {
    const ui = Wover.baseLang(browser.i18n.getUILanguage());
    const match = ui === 'en' ? null : Wover.LANGUAGES.find(([code]) => Wover.baseLang(code) === ui);
    await browser.storage.local.set({ settings: { ...Wover.DEFAULT_SETTINGS, targetLang: match ? match[0] : '' } });
  }
  if (!meta) await browser.storage.local.set({ meta: { installedAt: Date.now(), lastBackupAt: 0, schema: SCHEMA } });
  await startUp();
  if (reason === 'install') openDashboard('#settings');
});

browser.runtime.onStartup.addListener(async () => {
  await startUp();
  const { reviewOnStartup } = await Wover.getSettings();
  if (reviewOnStartup && (await reviewStatus()).due) await openReview();
});
browser.action.onClicked.addListener(() => openDashboard());
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'badge') updateBadge();
  else if (alarm.name === 'review') remindToReview();
});

async function startUp() {
  await migrate();
  if (!(await browser.alarms.get('badge'))) browser.alarms.create('badge', { periodInMinutes: 15 });
  await browser.action.setBadgeBackgroundColor({ color: '#52514e' });
  if (browser.action.setBadgeTextColor) await browser.action.setBadgeTextColor({ color: '#ffffff' });
  await updateBadge();
  await scheduleReview();
}

// Version 1 keyed words by spelling alone (w:<word>); move them to w:<lang>:<word>.
// Version 2 didn't record the translation's language; it was the one set in Settings.
async function migrate() {
  const all = await browser.storage.local.get(null);
  if (all.meta && all.meta.schema >= SCHEMA) return;
  const target = (all.settings && all.settings.targetLang) || '';
  const writes = {};
  const stale = [];
  for (const [key, entry] of Object.entries(all)) {
    if (!key.startsWith('w:') || !entry || typeof entry.word !== 'string') continue;
    const fixed = { ...entry, lang: Wover.normLang(entry.lang) || 'en' };
    if (typeof fixed.trLang !== 'string') fixed.trLang = fixed.translation ? target : '';
    const want = Wover.keyOfEntry(fixed);
    if (want === key && fixed.lang === entry.lang && fixed.trLang === entry.trLang) continue;
    const existing = writes[want] || (want !== key ? all[want] : null);
    writes[want] = existing && (existing.reviews || 0) > (fixed.reviews || 0) ? existing : fixed;
    if (want !== key) stale.push(key);
  }
  writes.meta = { ...(all.meta || {}), schema: SCHEMA };
  await browser.storage.local.set(writes); // write the new keys before removing the old ones
  if (stale.length) await browser.storage.local.remove(stale);
  index = null;
}

async function updateBadge() {
  const now = Date.now();
  const byLang = new Map();
  for (const w of await Wover.getAllWords()) {
    if ((w.due || 0) > now) continue;
    const lang = Wover.normLang(w.lang);
    byLang.set(lang, (byLang.get(lang) || 0) + 1);
  }
  const due = [...byLang.values()].reduce((a, b) => a + b, 0);
  const split = byLang.size > 1 ? ` (${[...byLang].map(([lang, n]) => `${Wover.langName(lang)} ${n}`).join(', ')})` : '';
  await browser.action.setBadgeText({ text: due ? (due > 999 ? '999+' : String(due)) : '' });
  await browser.action.setTitle({ title: due ? `Wover: ${due} word${due === 1 ? '' : 's'} to review${split}` : 'Wover: my words' });
}

/* ---------- review reminders ---------- */

// When you last reviewed or Wover last checked for words to review, and how many are due.
async function reviewStatus() {
  const { meta } = await browser.storage.local.get('meta');
  const now = Date.now();
  let last = (meta && meta.reviewCheckedAt) || 0;
  let words = 0;
  let due = 0;
  for (const w of await Wover.getAllWords()) {
    last = Math.max(last, w.lastReviewed || 0);
    words++;
    if ((w.due || 0) <= now) due++;
  }
  return { last, words, due };
}

const reviewPeriod = (settings) => settings.reviewEvery * 60 * Wover.MINUTE;

// Settings' reviewRepeat: reviewEvery hours after you last reviewed (or Wover last checked),
// open the review if words are due. Reviewing puts the check off again.
async function scheduleReview() {
  const settings = await Wover.getSettings();
  const { last, words } = await reviewStatus();
  if (!settings.reviewRepeat || !words) {
    await browser.alarms.clear('review');
    return;
  }
  const when = Math.max(last + reviewPeriod(settings), Date.now() + Wover.MINUTE);
  browser.alarms.create('review', { when });
}

async function remindToReview() {
  const settings = await Wover.getSettings();
  const { last, due } = await reviewStatus();
  if (!settings.reviewRepeat || Date.now() - last < reviewPeriod(settings) - Wover.MINUTE) await scheduleReview();
  else if (due) await openReview();
  else await checkedForReview();
}

async function openReview() {
  await checkedForReview();
  await openDashboard('#review');
}

// Count the next reviewEvery minutes from now.
async function checkedForReview() {
  const { meta } = await browser.storage.local.get('meta');
  await browser.storage.local.set({ meta: { ...(meta || {}), reviewCheckedAt: Date.now() } });
  await scheduleReview();
}

// The index as content scripts receive it: its maps as [key, value] lists.
async function getIndex() {
  if (!index) {
    const built = Wover.newIndex();
    for (const w of await Wover.getAllWords()) Wover.indexWord(built, w);
    index = index || built;
  }
  return { words: [...index.words], forms: [...index.forms] };
}

async function openDashboard(hash = '') {
  const base = browser.runtime.getURL('dashboard.html');
  try {
    for (const view of browser.extension.getViews({ type: 'tab' })) {
      if (!view.location.href.startsWith(base) || !view.woverTab) continue;
      if (hash) view.location.hash = hash;
      await browser.tabs.update(view.woverTab.id, { active: true });
      await browser.windows.update(view.woverTab.windowId, { focused: true });
      return;
    }
  } catch (err) {
    // Fall through and open a new tab.
  }
  await browser.tabs.create({ url: base + hash });
}

async function play(url) {
  if (!/^https:\/\//.test(url || '')) return { ok: false };
  try {
    if (currentAudio) currentAudio.pause();
    currentAudio = new Audio(url);
    await currentAudio.play();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/* ---------- lookups ---------- */

// forcedLang: look the word up in this language only (a word list, or "also German" in the popup).
async function lookup(text, pageLang, forcedLang) {
  const query = Wover.cleanText(text);
  if (!query) return { ok: false, error: 'Nothing to look up here.' };
  const settings = await Wover.getSettings();
  const prefs = {
    forced: Wover.normLang(forcedLang),
    preferred: settings.sourceLang !== 'auto' ? Wover.normLang(settings.sourceLang) : '',
    page: Wover.normLang(pageLang),
  };
  const id = [query, prefs.forced, prefs.preferred, prefs.page, settings.targetLang, JSON.stringify(settings.accents), settings.translator].join('|');
  if (cache.has(id)) return cache.get(id);

  // Translate from the language the word is expected to be in, so German "Gift" becomes poison, not a present.
  const hint = prefs.forced || prefs.preferred || prefs.page;
  const translation = settings.targetLang ? translate(query, settings, hint) : Promise.resolve(null);
  // Without a hint, the translator's guess at the language helps pick the dictionary section.
  prefs.detected = hint ? Promise.resolve('') : translation.then((r) => Wover.normLang(r && r.src), () => '');
  const [dict] = await Promise.allSettled([lookUpDictionary(query, prefs, settings.accents), translation]);
  let [tr] = await Promise.allSettled([translation]);

  // The dictionary found the word in another language than the translation assumed: translate again from it.
  const assumed = hint || (await prefs.detected);
  const found = dict.status === 'fulfilled' && dict.value ? dict.value.lang : '';
  if (settings.targetLang && found && found !== assumed && sourceCode(found) !== 'auto') {
    [tr] = await Promise.allSettled([translate(query, settings, found)]);
  }

  const lang = prefs.forced || prefs.preferred || prefs.page || (await prefs.detected) || 'en';
  const result = { ok: true, query, word: query, lang, languages: [], meanings: [], phonetic: '', audio: '' };
  if (dict.status === 'fulfilled' && dict.value) Object.assign(result, dict.value);
  else result.dictError = dict.status === 'rejected' ? errorText(dict.reason) : `No ${Wover.langName(lang)} dictionary entry found.`;
  if (tr.status === 'fulfilled') result.translation = tr.value;
  else result.translationError = errorText(tr.reason);

  // Only cache complete answers, so a network hiccup is retried next time.
  if (dict.status === 'fulfilled' && tr.status === 'fulfilled') {
    cache.set(id, result);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  return result;
}

async function lookUpDictionary(query, prefs, accents) {
  const lower = query.toLowerCase();
  const titles = [...new Set([lower, query])];
  const wikitext = fetchWikitext(titles[0]);
  let pick = null;

  try {
    for (const title of titles) {
      const data = await fetchDefinitions(title);
      const found = data && await rankLanguage(data, prefs);
      if (found && (!pick || found.rank < pick.rank)) pick = { title, data, ...found };
      if (pick && pick.rank === 0) break;
    }
    // Not in Wiktionary as written: try base forms (cats → cat, tried → try).
    if (!pick && !/\s/.test(lower)) {
      for (const title of Wover.variants(lower).slice(1, 5)) {
        const data = await fetchDefinitions(title);
        const found = data && await rankLanguage(data, prefs);
        if (found) { pick = { title, data, ...found }; break; }
      }
    }
  } catch (err) {
    if ((prefs.forced || prefs.preferred || prefs.page || 'en') === 'en') return lookUpFreeDictionary(lower, accents);
    throw err;
  }
  if (!pick) return null;

  // Other languages that have this spelling, offered in the popup.
  const languages = usableLanguages(pick.data).filter((code) => code !== pick.code).slice(0, 5)
    .map((code) => ({ code: Wover.normLang(code), name: sectionName(pick.data[code], code) }));

  let parsed = parseEntries(pick.data[pick.code]);
  let headword = pick.title;
  let inflection = '';
  // A pure inflection ("plural of cat"): show the base word instead.
  if (parsed.formOnly && parsed.lemma.toLowerCase() !== headword.toLowerCase()) {
    const data = await fetchDefinitions(parsed.lemma).catch(() => null);
    if (data && data[pick.code]) {
      inflection = parsed.formText;
      headword = parsed.lemma;
      parsed = parseEntries(data[pick.code]);
    }
  }

  const source = headword === titles[0] ? await wikitext : await fetchWikitext(headword);
  const sound = parsePronunciation(source, parsed.language, pick.code, accents);
  return {
    word: headword,
    lang: Wover.normLang(pick.code),
    language: parsed.language,
    languages,
    meanings: parsed.meanings,
    lemma: parsed.lemma && parsed.lemma.toLowerCase() !== headword.toLowerCase() ? parsed.lemma : '',
    inflection,
    phonetic: sound.phonetic,
    audio: sound.audio,
    source: 'Wiktionary',
    url: `https://en.wiktionary.org/wiki/${encodeURIComponent(headword.replace(/ /g, '_'))}#${encodeURIComponent(parsed.language.replace(/ /g, '_'))}`,
  };
}

async function fetchDefinitions(title) {
  const url = `https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(title.replace(/ /g, '_'))}`;
  const res = await fetchWithTimeout(url, { headers: WIKI_HEADERS });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Wiktionary answered ${res.status}.`);
  return res.json();
}

async function fetchWikitext(title) {
  try {
    const url = 'https://en.wiktionary.org/w/api.php?action=parse&format=json&formatversion=2'
      + `&prop=wikitext&redirects=1&page=${encodeURIComponent(title)}`;
    const res = await fetchWithTimeout(url, { headers: WIKI_HEADERS });
    if (!res.ok) return '';
    const data = await res.json();
    return (data.parse && data.parse.wikitext) || '';
  } catch (err) {
    return '';
  }
}

// Language sections with definitions. Translingual entries (symbols, ISO codes) only count
// when there is nothing else.
function usableLanguages(data) {
  const codes = Object.keys(data).filter((code) => Array.isArray(data[code]));
  const has = (code, real) => data[code].some((e) => e.definitions && e.definitions.length && (!real || e.language !== 'Translingual'));
  const real = codes.filter((code) => code !== 'other' && has(code, true));
  return real.length ? real : codes.filter((code) => has(code, false));
}

function sectionName(entries, code) {
  const entry = (entries || []).find((e) => e.language && e.language !== 'Translingual');
  return entry ? entry.language : Wover.langName(code);
}

// Which language section to show. rank 0: the forced, chosen or page language;
// 1: the translator's guess; 2: English; 3: whatever Wiktionary has.
async function rankLanguage(data, prefs) {
  const usable = usableLanguages(data);
  const find = (lang) => lang && usable.find((code) => Wover.normLang(code) === lang);
  if (prefs.forced) {
    const code = find(prefs.forced);
    return code ? { code, rank: 0 } : null;
  }
  const code = find(prefs.preferred) || find(prefs.page);
  if (code) return { code, rank: 0 };
  const guessed = find(await prefs.detected);
  if (guessed) return { code: guessed, rank: 1 };
  if (find('en')) return { code: find('en'), rank: 2 };
  return usable.length ? { code: usable[0], rank: 3 } : null;
}

function parseEntries(all) {
  // Wiktionary files Translingual entries (symbols, ISO codes) under English too.
  const own = (all || []).filter((e) => e.language !== 'Translingual');
  const entries = own.length ? own : all || [];
  const byPos = new Map();
  let lemma = '';
  let formText = '';
  let formOnly = true;
  for (const entry of entries) {
    for (const def of entry.definitions || []) {
      const { text, formOf } = cleanDefinition(def.definition || '');
      if (!text) continue;
      if (formOf) {
        if (!lemma) { lemma = formOf; formText = text; }
      } else {
        formOnly = false;
      }
      const rawExamples = def.parsedExamples ? def.parsedExamples.map((x) => x.example) : def.examples || [];
      const example = rawExamples.map(htmlToText).find(Boolean) || '';
      const pos = entry.partOfSpeech || '';
      if (!byPos.has(pos)) byPos.set(pos, []);
      const defs = byPos.get(pos);
      if (defs.length < 3) defs.push({ text: clip(text, 260), example: clip(example, 200) });
    }
  }
  return {
    meanings: [...byPos].slice(0, 4).map(([pos, defs]) => ({ pos, defs })),
    lemma,
    formText,
    formOnly: formOnly && !!lemma,
    language: (entries[0] && entries[0].language) || '',
  };
}

function cleanDefinition(html) {
  const body = parser.parseFromString(`<body>${html}`, 'text/html').body;
  const hasSubsenses = !!body.querySelector('ol, ul');
  body.querySelectorAll('ol, ul, dl, sup, style, link, .maintenance-line, .reference, .previewonly')
    .forEach((n) => n.remove());
  const text = tidy(body.textContent);
  // A heading like "Terms relating to animals." whose real senses follow as separate definitions.
  const heading = body.querySelector('.use-with-mention:not(.form-of-definition)');
  if (hasSubsenses && heading && tidy(heading.textContent) === text) return { text: '', formOf: '' };
  const link = body.querySelector('.form-of-definition-link');
  return { text, formOf: link ? tidy(link.textContent) : '' };
}

function htmlToText(html) {
  const body = parser.parseFromString(`<body>${html || ''}`, 'text/html').body;
  body.querySelectorAll('sup, style, link').forEach((n) => n.remove());
  return tidy(body.textContent);
}

const tidy = (s) => String(s || '').replace(/\s+/g, ' ').replace(/\s+([,.;:])/g, '$1').trim();
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

// The pattern of the regional recording you prefer for a language (Settings), or null for any.
function accentMatch(accents, lang) {
  const code = Wover.normLang(lang);
  const accent = (Wover.ACCENTS[code] || []).find((a) => a.id === (accents || {})[code]);
  return accent ? accent.match : null;
}

function languageSection(wikitext, language) {
  if (!wikitext || !language) return '';
  const name = language.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const heading = new RegExp(`^==\\s*${name}\\s*==\\s*$`, 'm').exec(wikitext);
  if (!heading) return '';
  const rest = wikitext.slice(heading.index + heading[0].length);
  const next = rest.search(/^==[^=].*==\s*$/m);
  return next === -1 ? rest : rest.slice(0, next);
}

function templateArgs(body) {
  const positional = [];
  const named = {};
  for (const part of body.split('|')) {
    const eq = part.indexOf('=');
    if (eq > 0 && /^\s*[a-z0-9]+\s*$/i.test(part.slice(0, eq))) named[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    else positional.push(part.trim());
  }
  return { positional, named };
}

// IPA and a recording from the {{IPA}} and {{audio}} templates of the word's language section.
function parsePronunciation(wikitext, language, code, accents) {
  const ipas = [];
  const audios = [];
  for (const line of languageSection(wikitext, language).split('\n')) {
    const lineAccent = [...line.matchAll(/\{\{\s*(?:a|accent)\s*\|([^{}]*)\}\}/g)].map((m) => m[1]).join(' ');
    for (const m of line.matchAll(/\{\{\s*IPA\s*\|([^{}]*)\}\}/g)) {
      const { positional, named } = templateArgs(m[1]);
      if (positional[0] !== code) continue;
      for (const value of positional.slice(1)) {
        if (/^[/[]/.test(value)) ipas.push({ value, tag: `${lineAccent} ${named.a || ''}` });
      }
    }
    for (const m of line.matchAll(/\{\{\s*audio\s*\|([^{}]*)\}\}/g)) {
      const { positional, named } = templateArgs(m[1]);
      if (positional[0] !== code || !positional[1]) continue;
      audios.push({ value: positional[1], tag: `${lineAccent} ${named.a || ''} ${positional[2] || ''} ${positional[1]}` });
    }
    // Spanish lists recordings inside its pronunciation template: {{es-pr|+<audio:Es-cielo.ogg<a:Latin America>>}}.
    for (const m of line.matchAll(/<audio:([^<>]+?)(?:<a:([^<>]*)>)?>/g)) {
      audios.push({ value: m[1].trim(), tag: `${lineAccent} ${m[2] || ''} ${m[1]}` });
    }
  }
  const prefer = accentMatch(accents, code);
  const pick = (list) => (prefer && list.find((x) => prefer.test(x.tag))) || list[0];
  const ipa = pick(ipas);
  const audio = pick(audios);
  return {
    phonetic: ipa ? ipa.value : '',
    audio: audio ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(audio.value.replace(/ /g, '_'))}` : '',
  };
}

// Used only when Wiktionary itself can't be reached.
async function lookUpFreeDictionary(word, accents) {
  const res = await fetchWithTimeout(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`The dictionary answered ${res.status}.`);
  const entries = await res.json();
  const byPos = new Map();
  const audios = [];
  let phonetic = '';
  for (const entry of entries) {
    phonetic = phonetic || entry.phonetic || '';
    for (const p of entry.phonetics || []) {
      if (p.text && !phonetic) phonetic = p.text;
      if (p.audio) audios.push({ value: p.audio, tag: p.audio });
    }
    for (const m of entry.meanings || []) {
      if (!byPos.has(m.partOfSpeech)) byPos.set(m.partOfSpeech, []);
      const defs = byPos.get(m.partOfSpeech);
      for (const d of m.definitions || []) {
        if (defs.length < 3) defs.push({ text: clip(d.definition || '', 260), example: clip(d.example || '', 200) });
      }
    }
  }
  const prefer = accentMatch(accents, 'en');
  const audio = (prefer && audios.find((a) => prefer.test(a.tag))) || audios[0];
  const headword = (entries[0] && entries[0].word) || word;
  return {
    word: headword,
    lang: 'en',
    language: 'English',
    languages: [],
    meanings: [...byPos].slice(0, 4).map(([pos, defs]) => ({ pos, defs })),
    lemma: '',
    inflection: '',
    phonetic,
    audio: audio ? audio.value : '',
    source: 'Free Dictionary API',
    url: `https://en.wiktionary.org/wiki/${encodeURIComponent(headword)}#English`,
  };
}

/* ---------- word forms ---------- */

// kaikki.org publishes Wiktionary's entries as data: a file per word and language, with every
// inflected form tagged (plural, past participle, genitive…).
const KAIKKI = 'https://kaikki.org/dictionary/';
// Wiktionary's names for languages Intl names differently (Wover.langName). kaikki.org files by them.
const WIKTIONARY_NAMES = {
  bn: ['Bengali'], tl: ['Tagalog'], si: ['Sinhalese'], sl: ['Slovene'],
  no: ['Norwegian Bokmål', 'Norwegian Nynorsk', 'Norwegian'], ku: ['Northern Kurdish', 'Central Kurdish'],
};
// Forms tagged with any of these aren't inflections of the word: the headword itself, notes on
// the table, other spellings, related words (Häuschen for Haus), helper verbs and forms nobody
// writes any more.
const SKIP_TAGS = new Set([
  'canonical', 'table-tags', 'inflection-template', 'class', 'romanization', 'auxiliary', 'alternative', 'abbreviation',
  'archaic', 'obsolete', 'dialectal', 'nonstandard', 'humorous', 'misspelling', 'pronunciation-spelling', 'Internet',
  'diminutive', 'augmentative', 'agent', 'noun-from-verb', 'relational', 'multiword-construction', 'includes-article',
  'error-unknown-tag',
]);
const OLD_TAGS = ['archaic', 'obsolete', 'dialectal'];
// On their own, these tags mark the verb's partner of the other aspect (побегать for бегать).
const ASPECT_TAGS = new Set(['perfective', 'imperfective']);
// Marks dictionaries add to help with reading that ordinary text leaves out: stress (Russian; in
// Italian, except on a last vowel: andàre but andò), tones on vowels (Serbo-Croatian kȕća, whose
// ć stays), vowel length (Latin), vowel signs (Arabic, Hebrew).
const ARABIC_MARKS = /[\u0640\u064b-\u065f\u0670]/g;
const TONES = /(?<=[aeiourAEIOURаеиоурАЕИОУР])[\u0300-\u0302\u0304\u030f\u0311]+/g;
const READING_MARKS = {
  ru: /[\u0300\u0301]/g, uk: /[\u0300\u0301]/g, be: /[\u0300\u0301]/g, bg: /\u0301/g, mk: /\u0301/g,
  sh: TONES, sl: TONES, lt: /[\u0300\u0301\u0303]/g, it: /[\u0300\u0301](?=\p{L})/gu, la: /[\u0304\u0306]/g,
  ar: ARABIC_MARKS, fa: ARABIC_MARKS, ur: ARABIC_MARKS, ps: ARABIC_MARKS, he: /[\u0591-\u05c7]/g,
};
const POS_NAMES = {
  adj: 'adjective', adv: 'adverb', name: 'proper noun', intj: 'interjection', pron: 'pronoun', prep: 'preposition',
  postp: 'postposition', num: 'numeral', det: 'determiner', conj: 'conjunction', abbrev: 'abbreviation',
};

// A word's family: { lemmas, groups, related } (see Wover.newEntry), empty when kaikki.org doesn't know the
// word. Throws when kaikki.org can't be reached, so the word is tried again later.
async function findFamily(word, lang) {
  const code = Wover.normLang(lang) || 'en';
  const found = await fetchKaikki(word, code);
  const family = { lemmas: [], groups: [], related: [] };
  if (!found) return family;
  family.groups = familyGroups(found.entries, word, code);
  // A form of another word (went → go): that word's family is this one's too.
  for (const { lemma, pos } of formOf(found.entries, code)) {
    if (lemma.toLowerCase() === word.toLowerCase() || family.lemmas.length === 2) continue;
    const entries = await fetchKaikkiIn(lemma, found.language);
    // Not a word only found in old texts or dialects (run is also a form of the dialectal rin).
    const senses = (entries || []).filter((e) => e.pos === pos).flatMap((e) => e.senses || []);
    if (!entries || (senses.length && senses.every((s) => (s.tags || []).some((t) => OLD_TAGS.includes(t))))) continue;
    family.lemmas.push(lemma);
    family.groups.push(...familyGroups(entries, lemma, code).map((g) => ({ ...g, of: lemma })));
  }
  family.groups = family.groups.slice(0, 8);
  // Words made from it or from its base word (happiness, unhappy, happily for happy), so saving
  // any of them recognises the others.
  const root = family.lemmas.length ? family.lemmas[0] : word;
  const rootEntries = root === word ? found.entries : (await fetchKaikkiIn(root, found.language)) || [];
  family.related = await relatedWords(root, rootEntries, found.language, code, word, familyForms(word, family));
  return family;
}

// Every spelling already in a family, lowercased.
function familyForms(word, family) {
  const out = new Set([word.toLowerCase(), ...family.lemmas.map((w) => w.toLowerCase())]);
  for (const g of family.groups) for (const [form] of g.forms) out.add(form.toLowerCase());
  return out;
}

/* ---------- related words ---------- */

const MAX_RELATED = 12;
const MAX_CHECKS = 40;   // kaikki.org files fetched to check related words, per saved word
// Etymology templates that build a word from one base word and affixes (happi+ness, un+happy).
const AFFIX_TEMPLATES = new Set(['affix', 'af', 'surf', 'prefix', 'pre', 'suffix', 'suf', 'confix', 'con', 'ety']);

// Words of the same family as word: derived words and their forms, [{ word, forms: [[form, tags]] }].
// A derived word from Wiktionary's list counts when its own etymology says it is word plus affixes,
// so compounds (quicksand, quickbeam for quick) and idioms stay out. Related words Wiktionary lists
// (decision, decisive for decide) count when they share the word's stem. The word this one is made
// from (happy for happiness) counts with its own derived words. skip: spellings already in the family.
async function relatedWords(word, entries, language, code, saved, skip) {
  const found = []; // [{ word, entries, score, base }]
  const seen = new Set(skip);
  let checks = 0;
  const check = async (candidates, base, verify, isBase = false) => {
    const todo = candidates.filter((c) => !seen.has(c.toLowerCase())).slice(0, Math.max(0, MAX_CHECKS - checks));
    checks += todo.length;
    for (const c of todo) seen.add(c.toLowerCase());
    for (let i = 0; i < todo.length; i += 5) {
      const chunk = todo.slice(i, i + 5);
      const fetched = await Promise.all(chunk.map((c) => fetchKaikkiIn(c, language).catch(() => null)));
      chunk.forEach((c, j) => {
        const e = fetched[j];
        if (!e || !e.length || !inUse(e)) return;
        if (verify && !affixBases(e, code).some((b) => b.toLowerCase() === base.toLowerCase())) return;
        // Words many languages translate are the ones readers meet.
        const score = e.reduce((n, x) => n + (x.translations || []).length + (x.senses || []).length, 0);
        found.push({ word: c, entries: e, score, base: isBase });
      });
    }
  };
  // The word it is made from (happy for happiness), whose derived words are family too.
  await check(affixBases(entries, code).filter((b) => sameStem(b, word)), word, false, true);
  const roots = [{ word, entries }, ...found.map((r) => ({ word: r.word, entries: r.entries }))];
  for (const root of roots) {
    const { listed, derived } = candidatesOf(root.entries, root.word, code);
    await check(listed, root.word, false);
    await check(derived, root.word, true);
  }
  found.sort((x, y) => (y.base - x.base) || (y.score - x.score));
  const taken = new Set(skip);
  const out = [];
  for (const r of found) {
    if (out.length === MAX_RELATED) break;
    if (taken.has(r.word.toLowerCase()) || r.word.toLowerCase() === saved.toLowerCase()) continue;
    taken.add(r.word.toLowerCase());
    const forms = new Map();
    for (const g of familyGroups(r.entries, r.word, code)) {
      for (const [form, tags] of g.forms) if (!forms.has(form) && !taken.has(form.toLowerCase())) forms.set(form, tags);
    }
    for (const f of forms.keys()) taken.add(f.toLowerCase());
    out.push({ word: r.word, forms: [...forms].slice(0, 30) });
  }
  return out;
}

// The single words Wiktionary lists as related to, derived from or opposite to word, closest first.
function candidatesOf(entries, word, code) {
  const pick = (field) => {
    const words = new Set();
    for (const e of entries) {
      for (const item of e[field] || []) {
        const w = item && typeof item.word === 'string' ? plainForm(item.word, code) : '';
        if (/^[\p{L}\p{M}]+$/u.test(w) && w.length <= 30 && w.toLowerCase() !== word.toLowerCase() && sameStem(w, word)) words.add(w);
      }
    }
    return [...words].sort((a, b) => Math.abs(a.length - word.length) - Math.abs(b.length - word.length));
  };
  // Antonyms count like derived words: only when made from the word (unhappy, not sad).
  return { listed: pick('related'), derived: [...new Set([...pick('derived'), ...pick('antonyms')])] };
}

// Senses so tagged belong to words few readers meet (unrun, goodt, happyology).
const RARE_TAGS = ['archaic', 'obsolete', 'dialectal', 'rare', 'nonce-word', 'humorous', 'nonstandard', 'Internet', 'misspelling'];
// Whether a word is in use: some sense of it isn't rare, old or dialectal, and isn't only another spelling.
function inUse(entries) {
  return entries.some((e) => (e.senses || []).some((s) => !(s.tags || []).some((t) => RARE_TAGS.includes(t) || t === 'alternative')
    && !(s.alt_of && s.alt_of.length) && (s.glosses || []).length));
}

// The single words Wiktionary lists as related to, derived from or opposite to word, closest first.
function candidatesOf(entries, word, code) {
  const pick = (field) => {
    const words = new Set();
    for (const e of entries) {
      for (const item of e[field] || []) {
        const w = item && typeof item.word === 'string' ? plainForm(item.word, code) : '';
        if (/^[\p{L}\p{M}]+$/u.test(w) && w.length <= 30 && w.toLowerCase() !== word.toLowerCase() && sameStem(w, word)) words.add(w);
      }
    }
    return [...words].sort((a, b) => Math.abs(a.length - word.length) - Math.abs(b.length - word.length));
  };
  // Antonyms count like derived words: only when made from the word (unhappy, not sad).
  return { listed: pick('related'), derived: [...new Set([...pick('derived'), ...pick('antonyms')])] };
}

// The base words of entries made from one word and affixes (happy, from happi+ness).
function affixBases(entries, code) {
  const out = new Set();
  for (const e of entries) {
    for (const t of e.etymology_templates || []) {
      if (!t || !AFFIX_TEMPLATES.has(t.name) || !t.args) continue;
      const a = t.args;
      if (t.name === 'ety' && a['2'] !== ':af') continue;
      const parts = [];
      for (let i = t.name === 'ety' ? 3 : 2; typeof a[i] === 'string'; i++) parts.push(a[i].replace(/<.*$/, '').trim());
      let base = '';
      if (t.name === 'prefix' || t.name === 'pre') base = parts[parts.length - 1];
      else if (t.name === 'suffix' || t.name === 'suf') base = parts[0];
      else if (t.name === 'confix' || t.name === 'con') base = parts.length === 3 ? parts[1] : '';
      else {
        const words = parts.filter((p) => p && !p.startsWith('-') && !p.endsWith('-'));
        base = words.length === 1 && parts.length > 1 ? words[0] : '';
      }
      base = base ? plainForm(base, code) : '';
      if (/^[\p{L}\p{M}]+$/u.test(base)) out.add(base);
    }
  }
  return [...out];
}

// Whether two words share a stem: the shorter one, less its last two letters, starts the longer
// one, after at most a short prefix (happy: happiness, unhappy; decide: decision; not lucky).
function sameStem(a, b) {
  const [short, long] = [a.toLowerCase(), b.toLowerCase()].sort((x, y) => x.length - y.length);
  const need = Math.max(3, short.length - 2);
  if (short.length < 3) return false;
  for (let i = 0; i <= Math.min(4, long.length - need); i++) {
    let n = 0;
    while (n < short.length && long[i + n] === short[n]) n++;
    if (n >= need) return true;
  }
  return false;
}

// kaikki.org's entries for a word (one per part of speech) and the language they were filed
// under, or null. A word typed in the wrong case (haus, not Haus) is tried the other way too.
async function fetchKaikki(word, code) {
  const names = WIKTIONARY_NAMES[code] || [Wover.langName(code)];
  const other = word === word.toLowerCase() ? word[0].toUpperCase() + word.slice(1) : word.toLowerCase();
  for (const spelling of [...new Set([word, other])]) {
    for (const language of names) {
      const entries = await fetchKaikkiIn(spelling, language);
      if (entries) return { language, entries };
    }
  }
  return null;
}

async function fetchKaikkiIn(word, language) {
  const chars = [...word];
  const path = [chars[0], chars.slice(0, 2).join(''), word].map(encodeURIComponent).join('/');
  const res = await fetchWithTimeout(`${KAIKKI}${encodeURIComponent(language)}/meaning/${path}.jsonl`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`kaikki.org answered ${res.status}.`);
  const entries = [];
  for (const line of (await res.text()).split('\n')) {
    try {
      if (line.trim()) entries.push(JSON.parse(line));
    } catch (err) {
      // A damaged line; the others still count.
    }
  }
  return entries;
}

// The inflected forms in kaikki.org entries by part of speech: [{ pos, forms: [[form, tags]] }].
function familyGroups(entries, word, code) {
  const self = word.toLowerCase();
  const byPos = new Map(); // part of speech -> form -> its tags
  for (const entry of entries) {
    const pos = POS_NAMES[entry.pos] || entry.pos || '';
    const forms = byPos.get(pos) || new Map();
    byPos.set(pos, forms);
    for (const f of entry.forms || []) {
      const tags = (f.tags || []).filter((t) => typeof t === 'string');
      if (!tags.length || tags.some((t) => SKIP_TAGS.has(t)) || tags.every((t) => ASPECT_TAGS.has(t))) continue;
      const form = plainForm(String(f.form || ''), code);
      if (!/\p{L}/u.test(form) || form.length > 40 || form.toLowerCase() === self) continue;
      forms.set(form, [...new Set([...(forms.get(form) || []), ...tags])]);
    }
  }
  // Compound tenses only add helper words to a form (bin gegangen, am schönsten): keep the form.
  // Forms split in two stay (fängt an, of anfangen), as do the forms of phrases (ice creams).
  const single = new Set([self]);
  for (const forms of byPos.values()) for (const form of forms.keys()) if (!form.includes(' ')) single.add(form.toLowerCase());
  const keep = ([form]) => !form.includes(' ') || self.includes(' ') || !form.toLowerCase().split(' ').some((w) => single.has(w));
  return [...byPos]
    .map(([pos, forms]) => ({ pos, forms: [...forms].filter(keep).slice(0, 100).map(([form, tags]) => [form, tags.join(', ').slice(0, 80)]) }))
    .filter((g) => g.forms.length);
}

// The words an inflected form belongs to, with its part of speech (went → go, verb): from the
// entries listed before the word's own, whose every sense is a form of another word. A word that
// is also a form of another (left, of leave; كتاب, of كاتب) keeps its own family. Derived words
// (Lehrer, the agent noun of lehren) and forms nobody uses any more (went, of wend) don't count.
function formOf(entries, code) {
  const out = [];
  for (const entry of entries) {
    const senses = entry.senses || [];
    if (!senses.length || !senses.every((s) => s.form_of && s.form_of.length)) break;
    for (const sense of senses) {
      if ((sense.tags || []).some((t) => SKIP_TAGS.has(t))) continue;
      for (const f of sense.form_of) {
        const lemma = f && typeof f.word === 'string' ? plainForm(f.word, code) : '';
        if (lemma && !out.some((o) => o.lemma === lemma)) out.push({ lemma, pos: entry.pos });
      }
    }
  }
  return out;
}

// A form as people write it: without reading marks (бе́гаю → бегаю), notes after it
// ("বইকে / boike (definite)") or a bound form's hyphen.
function plainForm(form, code) {
  const marks = READING_MARKS[code];
  const text = marks ? form.normalize('NFD').replace(marks, '').normalize('NFC') : form;
  return text.replace(/\u0671/g, '\u0627').replace(/\s*[/(,;].*$/, '').replace(/^[\s\-\u05be]+|[\s\-\u05be]+$/g, '')
    .replace(/\s+/g, ' ');
}

/* ---------- updating saved words ---------- */

// How each of Wover.UPGRADES is added to a word: the fields to merge into its entry.
const UPGRADERS = {
  family: async (entry) => ({ family: await findFamily(entry.word, entry.lang) }),
};
let upgradePublishedAt = 0;

// An update cut short when Firefox unloaded this page carries on.
browser.storage.local.get('upgrade').then(({ upgrade }) => {
  if (upgrade && upgrade.running && !job) upgradeWords(upgrade.all ? null : upgrade.pending || []);
}).catch(() => {});

// Bring saved words up to date with Wover.UPGRADES, one word at a time. keys: just these words
// (one just saved); otherwise every word that needs it. Progress is kept in storage ('upgrade')
// for the dashboard. Words are saved ten at a time, so pages don't redo their highlights for each.
async function upgradeWords(keys) {
  const wanted = keys || (await outdatedKeys());
  if (job) {
    for (const key of wanted) if (!job.keys.includes(key)) job.keys.push(key);
    job.status.all = job.status.all || !keys;
    await publishUpgrade(job, true);
    return;
  }
  const current = { keys: [...wanted], next: 0, stopped: false, status: { running: true, all: !keys, updated: 0, failed: 0, error: '' } };
  job = current;
  let batch = {};
  let failures = 0; // in a row
  const save = async () => {
    const done = batch;
    batch = {};
    if (!Object.keys(done).length) return;
    // The words as they are now: they may have been reviewed, edited or deleted meanwhile.
    const now = await browser.storage.local.get(Object.keys(done));
    const writes = {};
    for (const [key, { word, lang, patch, versions }] of Object.entries(done)) {
      const entry = now[key];
      if (entry && entry.word === word && entry.lang === lang) writes[key] = { ...entry, ...patch, upgrades: { ...entry.upgrades, ...versions } };
    }
    await browser.storage.local.set(writes);
  };
  try {
    await publishUpgrade(current, true);
    while (current.next < current.keys.length && !current.stopped) {
      const key = current.keys[current.next];
      const entry = (await browser.storage.local.get(key))[key];
      const patch = {};
      const versions = {};
      let failed = false;
      for (const upgrade of entry ? Wover.outdatedUpgrades(entry) : []) {
        try {
          Object.assign(patch, await UPGRADERS[upgrade.id](entry));
          versions[upgrade.id] = upgrade.version;
        } catch (err) {
          failed = true;
          current.status.error = errorText(err);
        }
      }
      if (Object.keys(versions).length) {
        batch[key] = { word: entry.word, lang: entry.lang, patch, versions };
        current.status.updated++;
      }
      if (failed) current.status.failed++;
      failures = failed ? failures + 1 : 0;
      current.next++;
      // Three words in a row failed: the service is down or this computer is offline. Try later.
      if (failures === 3) break;
      if (Object.keys(batch).length >= 10) await save();
      await publishUpgrade(current);
      if (current.next < current.keys.length) await new Promise((resolve) => setTimeout(resolve, 150));
    }
  } finally {
    await save().catch(() => {});
    current.status.running = false;
    current.status.stopped = current.stopped;
    await publishUpgrade(current, true).catch(() => {});
    job = null;
    // Words asked for while this update was finishing.
    const left = current.keys.slice(current.next);
    if (left.length && !current.stopped && failures < 3) upgradeWords(current.status.all ? null : left);
  }
}

async function outdatedKeys() {
  const all = await browser.storage.local.get(null);
  return Object.keys(all).filter((k) => k.startsWith('w:') && all[k] && Wover.outdatedUpgrades(all[k]).length);
}

// The update's progress for the dashboard: { running, all, done, total, updated, failed, error,
// stopped, at }, plus the words still to do for an update of a few words.
async function publishUpgrade({ keys, next, status }, force = false) {
  if (!force && Date.now() - upgradePublishedAt < 400) return;
  upgradePublishedAt = Date.now();
  await browser.storage.local.set({ upgrade: {
    ...status, done: next, total: keys.length, pending: status.all ? [] : keys.slice(next), at: Date.now(),
  } });
}

/* ---------- translation ---------- */

async function translateText(text, lang) {
  const settings = await Wover.getSettings();
  if (!settings.targetLang) return { ok: false, error: 'Choose your language in Wover’s settings first.' };
  if (sourceCode(lang) !== 'auto' && Wover.normLang(lang) === Wover.normLang(settings.targetLang)) {
    return { ok: false, same: true, error: 'It’s already in the language you translate into.' };
  }
  try {
    const result = await translate(String(text || '').slice(0, 450), settings, lang);
    return result ? { ok: true, ...result } : { ok: false, error: 'No translation found.' };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

// The translators' code for a language, or 'auto' to let them guess.
function sourceCode(lang) {
  const known = lang && Wover.LANGUAGES.find(([code]) => Wover.normLang(code) === Wover.normLang(lang));
  return known ? known[0] : 'auto';
}

// sourceLang: the text's language when known; translators guess it otherwise.
async function translate(text, settings, sourceLang) {
  const target = settings.targetLang;
  const source = sourceCode(sourceLang);
  if (source !== 'auto' && Wover.normLang(source) === Wover.normLang(target)) return null;
  const providers = settings.translator === 'google' ? ['google']
    : settings.translator === 'mymemory' ? ['mymemory']
    : Date.now() < googleBlockedUntil ? ['mymemory'] : ['google', 'mymemory'];
  let lastError = null;
  for (const provider of providers) {
    try {
      const result = provider === 'google'
        ? await googleTranslate(text, source, target)
        : await myMemoryTranslate(text, source, target, settings.myMemoryEmail);
      if (result && result.text) return result;
    } catch (err) {
      lastError = err;
      if (provider === 'google' && settings.translator === 'auto') googleBlockedUntil = Date.now() + 15 * Wover.MINUTE;
    }
  }
  if (lastError) throw lastError;
  return null;
}

async function googleTranslate(text, source, target) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&dj=1&dt=t&dt=bd'
    + `&sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}&q=${encodeURIComponent(text)}`;
  const res = await fetchWithTimeout(url, {}, 4000); // short: MyMemory is the fallback
  if (!res.ok) throw new Error(`Google Translate answered ${res.status}.`);
  const data = await res.json();
  const main = (data.sentences || []).map((s) => s.trans || '').join('').trim();
  const alts = (data.dict || []).slice(0, 3)
    .map((d) => ({ pos: d.pos || '', terms: (d.terms || []).filter((t) => t !== main).slice(0, 5) }))
    .filter((a) => a.terms.length);
  return { text: main, alts, src: data.src || source, target, provider: 'Google Translate' };
}

async function myMemoryTranslate(text, source, target, email) {
  const pair = `${source === 'auto' ? 'autodetect' : source}|${target}`;
  let url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(pair)}`;
  if (email) url += `&de=${encodeURIComponent(email)}`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error(`MyMemory answered ${res.status}.`);
  const data = await res.json();
  const main = decodeEntities((data.responseData && data.responseData.translatedText) || '').trim();
  if (data.quotaFinished || /MYMEMORY WARNING/i.test(main)) {
    throw new Error('MyMemory’s free daily limit is used up. Adding your email in Settings raises it.');
  }
  if (Number(data.responseStatus) !== 200) throw new Error(decodeEntities(data.responseDetails || 'MyMemory could not translate this.'));
  const seen = new Set([main.toLowerCase(), text.toLowerCase()]);
  const terms = [];
  for (const m of data.matches || []) {
    const t = decodeEntities(m.translation || '').trim();
    if (!t || t.length > 60 || Number(m.match) < 0.5 || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    terms.push(t);
    if (terms.length === 4) break;
  }
  return {
    text: main,
    alts: terms.length ? [{ pos: '', terms }] : [],
    src: (data.responseData && data.responseData.detectedLanguage) || source,
    target,
    provider: 'MyMemory',
  };
}

/* ---------- utilities ---------- */

async function fetchWithTimeout(url, options = {}, ms = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, credentials: 'omit', signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function decodeEntities(s) {
  return parser.parseFromString(`<body>${s}`, 'text/html').body.textContent;
}

function errorText(err) {
  if (!err) return 'Something went wrong.';
  if (err.name === 'AbortError') return 'The request timed out.';
  if (err.name === 'TypeError') return 'Network error. Check your connection.';
  return err.message || String(err);
}
