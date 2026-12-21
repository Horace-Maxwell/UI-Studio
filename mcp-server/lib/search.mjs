// Ranked search over a small catalogue, for questions phrased the way people and models phrase them. A query is cut
// into meaningful words; each word may also be met by a related term (weaker, because it is only related). An entry
// scores the sum of the rarities of the words it meets, and more for a word in its name.

/** Lower case, straight quotes dropped, accents and dashes flattened: "Fitts’s Law" and "fittss law" are one name. */
export const fold = (s) => String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/['’‘`´]/g, '').replace(/[\u2010-\u2015_/-]/g, ' ').replace(/(\d) (?=(?:px|pt|dp|ms)\b)/g, '$1').replace(/\s+/g, ' ').trim();

const STOP = new Set(('a an the of on in at to for and or with without by from about into than how what which when where why who should does do did is are be been can could would will my our your their his her its it this that these those i we you they '
  + 'use using used need needs want best good free open source some any too many much more most very long page screen app website site last ui ux up down out off design designs web interface user users people person now set').split(' '));

const stem = (x) => (x.length > 4 && x.endsWith('ies') ? `${x.slice(0, -3)}y` : /(ch|sh|x|ss)es$/.test(x) ? x.slice(0, -2) : x.length > 3 && x.endsWith('s') && !/(ss|us|is)$/.test(x) ? x.slice(0, -1) : x);

// One idea written as several words.
const COMPOUNDS = [[/\bdrop down/g, 'dropdown'], [/\bsign ?(up|in)\b/g, 'signup'], [/\blog in\b/g, 'login'], [/\be ?commerce\b/g, 'commerce'], [/\bcalls? to action\b/g, 'cta']];

/** The meaningful words of a query, each once. If every word is a stop word, all of them are kept. */
export function keywords(query, ignore = new Set()) {
  const all = COMPOUNDS.reduce((s, [re, to]) => s.replace(re, to), fold(query)).split(/[^\p{L}\p{N}.#+]+|(?<=\p{L})\+(?=\p{L})/u).map((w) => w.replace(/^[.+]+|[.+]+$/g, '').replace(/(\w)\.?js$/, '$1')).filter(Boolean);
  const kept = all.filter((w) => (w.length > 1 || /[^a-z]/.test(w)) && !STOP.has(w) && !ignore.has(stem(w)) && !/^\d+$/.test(w));
  return [...new Set((kept.length ? kept : all).map(stem))];
}

const escape = (k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Latin terms match at the start of a word ("pay" is not in "display"); Chinese has no spaces, so it matches anywhere.
// A whole word (or its plural) counts in full; a word that only begins with the term ("tab" in "table") counts for less.
function matcher(term) {
  if (!/[a-z0-9]/.test(term[0])) return (s) => (s.includes(term) ? 1 : 0);
  const whole = new RegExp(`(^|[^a-z0-9])${escape(term)}(s|es)?(?![a-z0-9])`);
  const start = new RegExp(`(^|[^a-z0-9])${escape(term)}`);
  return (s) => (whole.test(s) ? 1 : term.length > 3 && start.test(s) ? PREFIX : 0);
}

const NAME = 3;
const RELATED = 0.6;
const PREFIX = 0.4;
const EXACT_NAME = 100;

/**
 * createIndex(entries, { name, text, related, bonus, ignore, factor }) → search(query, keep)
 *   name/text: the entry's names (a list) and all its words; related: { word: [terms] }; bonus: a small tie-breaker;
 *   ignore: words that say nothing in this catalogue; factor(entry, words): scales a score, below 1 for a poor fit.
 *   search returns { hits, full }: entries best first; the first `full` of them meet every word of the query.
 */
export function createIndex(entries, { name, text, related = {}, bonus = () => 0, ignore = [], factor = () => 1 }) {
  const docs = entries.map((e) => ({ e, names: name(e).map(fold), name: fold(name(e).join(' ')), text: fold(text(e)) }));
  const rel = new Map(Object.entries(related).map(([k, v]) => [stem(k), v.map(fold)]));
  const skip = new Set(ignore.map(stem));
  return function search(query, keep = () => true) {
    const asked = keywords(query, skip);
    const keys = asked.map((k) => {
      const own = matcher(k);
      const others = (rel.get(k) || []).map(matcher);
      const meets = (s) => Math.max(own(s), ...others.map((m) => RELATED * m(s)));
      const met = docs.map((d) => (meets(d.text) ? Math.max(meets(d.text), NAME * meets(d.name)) : 0));
      const count = met.filter(Boolean).length;
      return { met, rarity: Math.log((docs.length + 1) / (count + 0.5)) };
    });
    const scored = [];
    const whole = fold(query);
    docs.forEach((d, i) => {
      if (!keep(d.e)) return;
      const n = keys.filter((k) => k.met[i]).length;
      const fit = factor(d.e, asked);
      if (n) scored.push({ e: d.e, all: n === keys.length && fit === 1, s: (keys.reduce((s, k) => s + k.met[i] * k.rarity, 0) + bonus(d.e)) * fit + (d.names.includes(whole) ? EXACT_NAME : 0) });
    });
    scored.sort((a, b) => b.all - a.all || b.s - a.s);
    const full = scored.filter((h) => h.all);
    // Enough entries meet every word: those are the answer. Otherwise add the partial matches near the best score.
    const ENOUGH = 5;
    if (full.length >= ENOUGH || keys.length < 2) return { hits: full.map((h) => h.e), full: full.length };
    const top = Math.max(0, ...scored.map((h) => h.s));
    const near = scored.filter((h) => !h.all && h.s >= top * 0.15).filter((h, i) => h.s >= top * 0.4 || full.length + i < ENOUGH);
    return { hits: [...full, ...near].map((h) => h.e), full: full.length };
  };
}

export function partialNote({ hits, full }) {
  if (full === hits.length) return {};
  return { note: full ? `The first ${full} match every word of the query; the rest match some of them.` : 'No entry matched every word; these match some of them, the closest first.' };
}

/** Words people use for what the laws call something else. */
export const LAW_RELATED = {
  accessibility: ['accessible', 'wcag', 'a11y', 'assistive'], a11y: ['accessible', 'wcag', 'assistive'], typography: ['typographic', 'type', 'font', 'line length'], font: ['typographic', 'type'], onboarding: ['first time', 'novice', 'learn'],
  cta: ['primary action', 'target'], dropdown: ['choice', 'option', 'menu'], commerce: ['checkout', 'basket', 'payment'], signup: ['form', 'field'], dark: ['theme', 'contrast'],
  animation: ['motion', 'animate'], motion: ['animation'], button: ['target', 'control'], tap: ['target', 'touch', 'press'], placement: ['distance', 'close to', 'position', 'edge'], position: ['placement', 'edge'],
  mobile: ['phone', 'thumb', 'touch'], phone: ['mobile', 'thumb', 'touch'], color: ['colour'], colour: ['color'], blind: ['colour-', 'sole cue', 'colour not'], gray: ['grey'], loading: ['wait', 'progress', 'response time'], spinner: ['progress'],
  duration: ['ms', 'seconds', 'time'], option: ['choice'], choice: ['option'], menu: ['choice', 'option'], item: ['choice', 'option'], group: ['proximity', 'region', 'similarity'], spacing: ['proximity', 'space'], form: ['field', 'input'], field: ['form', 'input'],
  zone: ['reach'], '24px': ['target size'], '44px': ['target size'], '44pt': ['target size'], '48px': ['target size'], '48dp': ['target size'], remember: ['memory', 'recall'], undo: ['reverse', 'recover', 'control and freedom'], consistent: ['consistency', 'standard'], cluttered: ['minimalist', 'simplicity', 'clutter'], trust: ['credib'], icon: ['label'], navigation: ['menu', 'wayfinding'],
};

const FRAMEWORKS = ['react', 'vue', 'svelte', 'angular', 'solid', 'flutter', 'swiftui'];
/** A resource for another framework than the one asked for is a poor answer; one for any stack is not. */
export function stackFit(e, asked) {
  const want = FRAMEWORKS.filter((f) => asked.includes(f));
  const has = FRAMEWORKS.filter((f) => (e.stack || []).some((s) => fold(s).split(' ')[0] === f));
  return want.length && has.length && !want.some((f) => has.includes(f)) ? 0.3 : 1;
}

/** English words for what the resource catalogue mostly describes in Chinese. */
export const RESOURCE_RELATED = {
  accessible: ['a11y', 'aria', '无障碍', '可访问'], accessibility: ['a11y', 'aria', '无障碍', '可访问'], admin: ['中后台', '后台'], animation: ['动画', '动效', 'motion', 'animated'], animated: ['动画', '动效', 'animation'], motion: ['动效', '动画', 'animation'],
  avatar: ['头像'], background: ['背景'], calendar: ['日历', '日期'], carousel: ['轮播'], chart: ['图表', '可视化'], chat: ['聊天', '对话'], chinese: ['中文', '国内', 'antd', 'tdesign'], color: ['配色', '色阶', 'palette'], colour: ['配色', '色阶', 'palette', 'color'],
  component: ['组件'], dashboard: ['仪表盘', '中后台', '后台模板'], date: ['日期', '日历', 'calendar'], dropdown: ['select', 'combobox', '下拉'], parallax: ['滚动', 'scroll', '视差'], commerce: ['电商', 'shop', '商城'], tab: ['标签页', '选项卡'], progress: ['进度'], tooltip: ['气泡', '提示'], typography: ['字体', '排版'], dialog: ['modal', '弹窗', '弹层', '对话框'], modal: ['dialog', '弹窗', '弹层', '对话框'], drag: ['拖拽', 'dnd'], drop: ['拖拽', 'dnd'], editor: ['编辑器', '富文本'],
  effect: ['特效', '动效'], flowchart: ['流程图'], font: ['字体', 'webfont', 'typeface'], typeface: ['字体', 'font'], form: ['表单'], gradient: ['渐变'], graph: ['关系图', '图表'], headless: ['无头', '无样式'], icon: ['图标'], illustration: ['插画'],
  inspiration: ['灵感', '网站画廊'], landing: ['落地页'], library: ['组件库'], map: ['地图'], mobile: ['移动端', 'h5'], mockup: ['样机'], notification: ['通知', 'toast', '消息提示'], toast: ['通知', '消息提示'], onboarding: ['新手引导'], pairing: ['pair', '搭配', '配对'], palette: ['配色', '色阶'],
  photo: ['图片', '照片', '摄影'], picker: ['选择器', '日历'], rich: ['富文本'], scroll: ['滚动'], select: ['下拉', 'combobox'], sound: ['音效'], table: ['表格', '数据网格'], grid: ['数据网格', '表格', '栅格'], template: ['模板'], theme: ['主题'], upload: ['上传'], video: ['视频'], virtual: ['虚拟'],
  wechat: ['微信', '小程序'], miniprogram: ['小程序'],
};

const STACK_NAMES = { javascript: 'js', typescript: 'ts', 'react native': 'react native', nextjs: 'next', nuxtjs: 'nuxt', jetpack: 'compose' };
const stackName = (s) => {
  const x = fold(s).replace(/\.js\b|(?<=vue|react|next|nuxt|svelte|solid|alpine|three)js\b/g, '').replace(/ css$/, '').replace(/\s*v?\d+(\.\d+)*$/, '').trim();
  return STACK_NAMES[x] || x;
};
/** Does a resource serve the stack asked for? "Vue.js", "Vue 3" and "Vue" are one stack; "React" is not "React Native". */
export function stackMatches(asked, stacks) {
  const want = asked.split(/\s*(?:[,+&/]|\band\b)\s*/i).map(stackName).filter(Boolean);
  const has = (stacks || []).map(stackName);
  return want.some((w) => has.includes(w));
}
