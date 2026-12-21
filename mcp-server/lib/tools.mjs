// The UI-Studio tools a remote host (ChatGPT, Codex, any MCP client) can call. Each one is read-only, keeps nothing
// between calls and works on its own: it searches the knowledge the skills ship (design laws, design systems, the UI
// resources catalogue), writes a look or a DESIGN.md as component-library themes, measures a colour pair, or scans one
// source file with the static lint rules. Nothing here renders a page, opens a browser or reaches another server.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './validate.mjs';
import { scanSource, ScanError } from './scan.mjs';
import { createIndex, fold, partialNote, stackFit, stackMatches, LAW_RELATED, RESOURCE_RELATED } from './search.mjs';
import { parseColor, contrastRatio, composite, toHex } from '../../skills/ui-evaluator/scripts/lib/util/color.mjs';
import { buildLook } from '../../skills/ui-evaluator/scripts/lib/looks/generate.mjs';
import { KITS, KIT_IDS, kitTheme, designTheme, themeProblems } from '../../skills/ui-evaluator/scripts/lib/looks/kits.mjs';
import { customise } from '../../skills/ui-evaluator/scripts/lib/commands/look.mjs';
import { parseDesign } from '../../skills/ui-evaluator/scripts/lib/tokens/design.mjs';

const SKILLS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');
const readJson = (...p) => JSON.parse(fs.readFileSync(path.join(SKILLS, ...p), 'utf8'));
const LAWS = readJson('ui-studio', 'knowledge', 'laws.json');
const SYSTEMS = readJson('ui-studio', 'knowledge', 'systems.json');
const CATALOG = readJson('ui-build', 'kits', 'catalog.json');
const LOOKS = readJson('ui-build', 'looks', 'looks.json');
export const VERSION = readJson('ui-evaluator', 'scripts', 'package.json').version;

const LOOK_IDS = LOOKS.looks.map((l) => l.id);
const CATEGORY_IDS = CATALOG.categories.map((c) => c.id);

/** A tool's own failure: shown to the model as an error result, never as a protocol error. */
export class ToolError extends Error {}

// --- shared schema pieces ----------------------------------------------------------------------------------------
const str = (description, extra = {}) => ({ type: 'string', ...(description ? { description } : {}), ...extra });
const obj = (properties, required = [], description) => ({ type: 'object', ...(description ? { description } : {}), properties, required, additionalProperties: false });
const looseObj = (description) => ({ type: 'object', description, additionalProperties: true });
const arr = (items, description, extra = {}) => ({ type: 'array', ...(description ? { description } : {}), items, ...extra });
const themeFile = obj({
  kit: str('Kit id'),
  file: str('Suggested file name'),
  how: str('How to apply the file in that library'),
  text: str('The theme file itself (CSS or JSON)'),
}, ['kit', 'file', 'how', 'text']);

const lawBrief = (e) => ({ id: e.id, name: e.name, aka: e.aka || [], family: e.family, grade: e.grade, statement: e.statement, do: e.do });
const lawBriefSchema = obj({ id: str(''), name: str(''), aka: arr(str(''), ''), family: str(''), grade: str(''), statement: str(''), do: str('') }, ['id', 'name', 'aka', 'family', 'grade', 'statement', 'do']);

const LAW_ORDER = { A: 0.04, B: 0.03, C: 0.01, D: 0 };
const searchLaws = createIndex(LAWS.laws, {
  name: (e) => [e.id, e.name, ...(e.aka || [])],
  text: (e) => [e.id, e.name, ...(e.aka || []), e.family, e.statement, e.do, e.check, e.misuse].join(' '),
  related: LAW_RELATED,
  bonus: (e) => LAW_ORDER[e.grade] || 0,
  ignore: ['law', 'principle', 'rule', 'apply', 'check', 'them', 'guide', 'guideline', 'web'],
});
const searchResources = createIndex(CATALOG.items, {
  name: (e) => [e.id, e.name, e.name.replace(/\s*[（(].*$/, '')],
  text: (e) => [e.id, e.name, e.desc_zh, e.category.replace(/^ui-/, ''), ...(e.tags || []), ...(e.stack || [])].join(' '),
  related: RESOURCE_RELATED,
  bonus: (e) => (e.pick ? 1 : 0),
  ignore: ['component', 'library', 'kit', 'tool', 'package', 'resource'],
  factor: stackFit,
});

// A colour copied without its # is still that colour.
const colourText = (s) => (/^\s*([0-9a-f]{3}|[0-9a-f]{6})\s*$/i.test(String(s ?? '')) ? `#${String(s).trim()}` : s);

/**
 * One entry by id, name or alias; else the only entry with one name that holds every word asked for. When several could
 * be meant, none is returned: a wrong entry given confidently is worse than a list of the closest.
 */
function findNamed(list, q, names, ignore = []) {
  const n = fold(q);
  if (!/[\p{L}\p{N}]{2}/u.test(n)) return undefined;
  const all = list.map((e) => ({ e, names: names(e).map(fold) }));
  const only = (f) => {
    const hits = all.filter(({ names: x }) => x.some(f));
    return hits.length === 1 ? hits[0].e : undefined;
  };
  // "Hicks law", "Hick's law" and "Hick law" are one name.
  const plain = (x) => x.replace(/\blaw\b/g, '').replace(/s\b/g, '').replace(/[^\p{L}\p{N}]/gu, '');
  const w = n.split(/[^\p{L}\p{N}.]+/u).filter((x) => x && !/^(the|a|an|of|laws?|rules?|effect|principles?|heuristics?|is|what|\d)$/.test(x));
  const kept = w.filter((x) => !ignore.includes(x));
  const starts = kept.map((x) => new RegExp(`(^|[^\\p{L}\\p{N}])${x.replace(/\./g, '\\.')}${x.length < 4 ? '(?![\\p{L}\\p{N}])' : ''}`, 'u'));
  const found = only((x) => x === n) || (plain(n) && only((x) => plain(x) === plain(n))) || (starts.length ? only((x) => starts.every((r) => r.test(x))) : undefined);
  // "GOV.UK Design System (GDS)": try the name without its note.
  const bare = q.replace(/\s*\([^)]*\)/g, '');
  return found || (bare !== q ? findNamed(list, bare, names, ignore) : undefined);
}
const findLaw = (q) => findNamed(LAWS.laws, q, (e) => [e.id, e.name, ...(e.aka || [])]);
const SYSTEM_AKA = { material3: ['Material You', 'Material 3', 'M3', 'MD3'], 'apple-hig': ['HIG', 'iOS'], 'ant-design-5': ['antd'], 'govuk-design-system': ['GDS', 'UK government'], uswds: ['US government', 'United States government'] };
const findSystem = (q) => findNamed(SYSTEMS.systems, q, (s) => [s.id, s.name, ...(SYSTEM_AKA[s.id] || []), s.owner], ['design', 'system', 'language', 'guidelines', 'ui', 'next']);

/** Forgive how a DESIGN.md is pasted: in a code fence, after blank lines, or with hex colours unquoted (a comment in YAML). */
function tidyDesignMd(text) {
  const t = text.replace(/^\uFEFF/, '').trim().replace(/^```[\w-]*\r?\n([\s\S]*?)\r?\n```$/, '$1').trimStart();
  const end = t.indexOf('\n---', 3);
  if (!t.startsWith('---') || end < 0) return t;
  return t.slice(0, end).replace(/^([ \t]*[\w-]+:[ \t]*)(#[0-9a-f]{3,8})(?=[ \t]*(?:#.*)?\r?$)/gim, '$1"$2"') + t.slice(end);
}

function startSteps(s) {
  const steps = [];
  if (s.official_library) steps.push(`On ${s.name}'s own platform or stack, use its library (${s.official_library}) and its tokens as they are.`);
  if (s.closest_look) steps.push(`For a website in its manner, start from the look "${s.closest_look}"${s.closest_kit ? ` on the kit "${s.closest_kit}"` : ''} (create_look_theme) with the product's own accent colour.`);
  steps.push(`Keep its touch target (${s.tokens?.touch_target_min || 'at least 44 px'}) and focus style.`);
  if (s.ideas_only) steps.push('Ideas only: borrow its principles, not its text, components, icons or assets.');
  steps.push("Never use the company's logo, product names, product photographs or fonts the product cannot license.");
  return steps;
}

const TOKEN_RULES = new Set(['COL-01', 'LAY-01']);
const LEVELS = ['gate', 'soft', 'advisory', 'possible'];
const MAX_HITS = 60;
const PER_RULE = 5;
/** Accessibility first, then by level; a rule that fires often shows PER_RULE hits before the rest fill the space. */
function pickHits(all) {
  const rank = (h) => (h.wcag.length ? 0 : 10) + LEVELS.indexOf(h.level);
  const seen = {};
  const sorted = all.map((h) => ({ h, extra: (seen[h.rule] = (seen[h.rule] || 0) + 1) > PER_RULE })).sort((a, b) => a.extra - b.extra || rank(a.h) - rank(b.h));
  return sorted.slice(0, MAX_HITS).sort((a, b) => rank(a.h) - rank(b.h)).map((x) => x.h);
}

const LINT_EXT = { html: 'html', css: 'css', jsx: 'jsx', tsx: 'tsx', vue: 'vue', svelte: 'svelte', astro: 'astro' };
const NOT_CHECKED = 'A static scan of the source text only. Not checked: anything that needs the page rendered (contrast as drawn, layout and overflow, focus order and keyboard use, touch-target size, motion as played, screen-reader output). Run the UI-Studio browser checks locally, or test by hand, before calling a page accessible.';

// --- the tools --------------------------------------------------------------------------------------------------
export const TOOLS = [
  {
    name: 'search_design_laws',
    title: 'Search design laws',
    description: `Search UI-Studio's catalogue of ${LAWS.laws.length} design laws, principles and heuristics (Fitts's law, Hick's law, Gestalt grouping, memory limits, Nielsen's heuristics, Norman's principles and more). Each result has an evidence grade (A replicated HCI law or normative standard, B reliable effect, C contested, D rule of thumb), a one-line statement and what to do on a page. Use it when someone asks which principle applies to a design question, or wants the reasoning behind a layout choice. Entries matching every word of the query come first, then close partial matches, with a note. With an empty query and a family or grade, lists that whole group. Use get_design_law for one entry in full.`,
    inputSchema: obj({
      query: str('Words to look for, in English, such as "target size" or "choice overload"; may be empty when a family or grade is given', { maxLength: 200 }),
      family: str('Only this family', { enum: LAWS.families }),
      grade: str('Only this evidence grade', { enum: ['A', 'B', 'C', 'D'] }),
      limit: { type: 'integer', description: 'Most results to return (default 10)', minimum: 1, maximum: 30 },
    }, ['query']),
    outputSchema: obj({ total: { type: 'integer', description: 'How many entries matched' }, results: arr(lawBriefSchema, 'The best matches first'), note: str('Present when some results match only part of the query') }, ['total', 'results']),
    run({ query, family, grade, limit = 10 }) {
      const inGroup = (e) => (!family || e.family === family) && (!grade || e.grade === grade);
      if (!query.trim()) {
        if (!family && !grade) throw new ToolError('Give a query, a family or a grade.');
        const group = LAWS.laws.filter(inGroup).sort((a, b) => a.grade.localeCompare(b.grade));
        return { total: group.length, results: group.slice(0, limit).map(lawBrief) };
      }
      const found = searchLaws(query, inGroup);
      return { total: found.hits.length, results: found.hits.slice(0, limit).map(lawBrief), ...partialNote(found) };
    },
  },
  {
    name: 'get_design_law',
    title: 'Get a design law',
    description: 'One design law, principle or heuristic from the UI-Studio catalogue in full: the statement, what to do on a page, how to check it on a screenshot, how it is commonly misused, any numbers, the evidence grade and the source. Give its id (from search_design_laws) or its name, such as "Fitts\'s law".',
    inputSchema: obj({ law: str('The entry\'s id or name', { minLength: 1, maxLength: 120 }) }, ['law']),
    outputSchema: obj({ law: looseObj('The entry: id, name, aka, family, grade, statement, do, check, misuse, numbers, source') }, ['law']),
    run({ law }) {
      const e = findLaw(law);
      if (!e) {
        const near = searchLaws(law).hits.slice(0, 3).map((x) => `${x.name} (${x.id})`);
        throw new ToolError(`No single entry is named "${law.slice(0, 120)}". ${near.length ? `Closest: ${near.join(', ')}.` : 'Try search_design_laws with a word from its name.'}`);
      }
      return { law: e };
    },
  },
  {
    name: 'list_design_systems',
    title: 'List design systems',
    description: `The ${SYSTEMS.systems.length} design systems UI-Studio summarises from each system's own published documentation (Apple Human Interface Guidelines, Material 3, Fluent 2, Carbon, Spectrum 2, Primer, GOV.UK, USWDS, Ant Design, TDesign, Arco, Semi, HarmonyOS, WeChat and others): owner, platforms, whether it lends ideas only, and the closest UI-Studio look and component-library kit. Use get_design_system for one in full.`,
    inputSchema: obj({}),
    outputSchema: obj({
      checked: str('When the summaries were last checked against the sources'),
      systems: arr(obj({
        id: str(''), name: str(''), owner: str(''), kind: str(''), platforms: arr(str(''), ''), ideas_only: { type: 'boolean', description: 'Its text, components and assets are for its own platform; borrow principles only' },
        closest_look: { type: ['string', 'null'] }, closest_kit: { type: ['string', 'null'] }, official_library: { type: ['string', 'null'] },
      }, ['id', 'name', 'owner', 'kind', 'platforms', 'ideas_only', 'closest_look', 'closest_kit', 'official_library']), ''),
    }, ['checked', 'systems']),
    run() {
      return {
        checked: SYSTEMS.checked,
        systems: SYSTEMS.systems.map((s) => ({ id: s.id, name: s.name, owner: s.owner, kind: s.kind, platforms: s.platforms || [], ideas_only: !!s.ideas_only, closest_look: s.closest_look || null, closest_kit: s.closest_kit || null, official_library: s.official_library || null })),
      };
    },
  },
  {
    name: 'get_design_system',
    title: 'Get a design system',
    description: "One design system as UI-Studio summarises it, in the project's own words with links to its sources: principles, published tokens (layout, type scale, radii, motion, touch targets), component, content and accessibility conventions, when to follow it, the closest look and kit, and the first steps for building in its manner. Values that could not be confirmed are listed as unverified. Give its id (from list_design_systems) or its name, such as \"Material 3\" or \"GOV.UK\".",
    inputSchema: obj({ system: str("The system's id or name", { minLength: 1, maxLength: 120 }) }, ['system']),
    outputSchema: obj({ system: looseObj('The summary, with its sources'), start_steps: arr(str(''), 'How to start a build in its manner') }, ['system', 'start_steps']),
    run({ system }) {
      const s = findSystem(system);
      if (!s) throw new ToolError(`No single design system matches "${system.slice(0, 120)}". list_design_systems names them all.`);
      return { system: s, start_steps: startSteps(s) };
    },
  },
  {
    name: 'search_ui_resources',
    title: 'Search UI resources',
    description: `Search UI-Studio's catalogue of ${CATALOG.items.length} UI resources: component libraries, animation and effect kits, charts, tables, editors, templates, icons, illustrations, fonts and design-system kits, with their link, stack, install command and the generic-AI-look risks each tends to bring. Descriptions are in Chinese (description_zh); translate them for the person when needed. Use it when someone needs a component, library or asset for a build. Entries matching every word come first, then close partial matches, with a note; filter by category or stack to narrow.`,
    inputSchema: obj({
      query: str('Words to look for, such as "date picker" or "chart react"; may be empty when a category or stack is given', { maxLength: 200 }),
      category: str('Only this category', { enum: CATEGORY_IDS }),
      stack: str('Only resources for this stack, such as React, Vue, Svelte, HTML, Tailwind, Flutter or SwiftUI', { maxLength: 40 }),
      picks_only: { type: 'boolean', description: "Only the catalogue's own first choices" },
      avoid_ai_tells: { type: 'boolean', description: 'Leave out resources likely to give a page a generic AI look' },
      limit: { type: 'integer', description: 'Most results to return (default 10)', minimum: 1, maximum: 40 },
    }, ['query']),
    outputSchema: obj({
      total: { type: 'integer', description: 'How many entries matched' },
      results: arr(obj({
        id: str(''), name: str(''), category: str(''), stack: arr(str(''), ''), url: str(''), install: { type: ['string', 'null'] },
        description_zh: str('The description, in Chinese'), tags: arr(str(''), ''), first_choice: { type: 'boolean' }, tell_risk: arr(str(''), 'Generic-AI-look tells it tends to trip'),
      }, ['id', 'name', 'category', 'stack', 'url', 'install', 'description_zh', 'tags', 'first_choice', 'tell_risk']), 'The best matches first'),
      note: str('Present when some results match only part of the query'),
    }, ['total', 'results']),
    run({ query, category, stack, picks_only, avoid_ai_tells, limit = 10 }) {
      const kept = (e) => (!category || e.category === category) && (!stack || stackMatches(stack, e.stack)) && (!picks_only || e.pick) && (!avoid_ai_tells || !e.tell_risk.length);
      if (!query.trim() && !category && !stack) throw new ToolError('Give a query, a category or a stack.');
      const listed = () => CATALOG.items.filter(kept).sort((a, b) => !!b.pick - !!a.pick || a.name.localeCompare(b.name));
      const found = query.trim() ? searchResources(query, kept) : { hits: listed(), full: listed().length };
      return {
        total: found.hits.length,
        results: found.hits.slice(0, limit).map((e) => ({ id: e.id, name: e.name, category: e.category, stack: e.stack, url: e.url, install: e.install || null, description_zh: e.desc_zh || '', tags: e.tags || [], first_choice: !!e.pick, tell_risk: e.tell_risk || [] })),
        ...(found.hits.length ? partialNote(found) : stack ? { note: `Nothing for this query lists the stack "${stack}". Try without the stack, or with its plain name (React, Vue, Svelte, HTML, Tailwind, Flutter, SwiftUI).` } : {}),
      };
    },
  },
  {
    name: 'list_looks_and_kits',
    title: 'List looks and kits',
    description: `The ${LOOKS.looks.length} curated looks UI-Studio builds from (what each one fits) and the ${KITS.length} component libraries a look can be written for as a theme (shadcn/ui, Tailwind, daisyUI, Pico, Bootstrap, MUI, Mantine, Ant Design, Ant Design Mobile, TDesign, Arco, Semi, Element Plus, Vant, Nuxt UI, Naive UI). Use it before create_look_theme to choose a look for the subject and a kit for the stack.`,
    inputSchema: obj({}),
    outputSchema: obj({
      looks: arr(obj({ id: str(''), name: str(''), summary: str('What it looks like and what it fits'), dark: { type: 'boolean' } }, ['id', 'name', 'summary', 'dark']), ''),
      kits: arr(obj({ id: str(''), name: str(''), stack: arr(str(''), ''), file: str('The theme file it writes'), how: str('How to apply it') }, ['id', 'name', 'stack', 'file', 'how']), ''),
    }, ['looks', 'kits']),
    run() {
      return {
        looks: LOOKS.looks.map((l) => ({ id: l.id, name: l.name, summary: l.summary, dark: !!l.dark })),
        kits: KITS.map((k) => ({ id: k.id, name: k.name, stack: k.stack, file: `look.${k.id}.${k.ext}`, how: k.how })),
      };
    },
  },
  {
    name: 'create_look_theme',
    title: 'Create a look theme',
    description: "Write one of UI-Studio's curated looks as code: the look's CSS tokens (look.css), its DESIGN.md with placeholders to fill, and, if kits are named, the same look as the theme file of each component library. An accent colour, a ground hue or larger type for older readers can be given; the colours are then solved again so that each mapped text pair reaches a 4.5:1 contrast ratio as computed (check the rendered page too). Returns text for the person to save in their project; nothing is written anywhere.",
    inputSchema: obj({
      look: str('The look id (list_looks_and_kits)', { enum: LOOK_IDS }),
      accent: str("The product's own accent colour as hex, rgb() or oklch(); ignored by dark looks", { maxLength: 60 }),
      ground_hue: { type: 'number', description: 'The hue of the grounds and greys, 0 to 360 (for example 80 for paper, 230 for a cool grey)', minimum: 0, maximum: 360 },
      care: { type: 'boolean', description: 'Larger type and controls for older readers' },
      kits: arr(str('Kit id', { enum: KIT_IDS }), 'Component libraries to write the look for', { maxItems: KIT_IDS.length, uniqueItems: true }),
    }, ['look']),
    outputSchema: obj({
      look: str(''),
      customised: arr(str(''), 'What was changed from the look as published'),
      look_css: str('The tokens, to link after the base stylesheet'),
      design_md: str("The look's DESIGN.md; fill its placeholders"),
      kit_themes: arr(themeFile, ''),
    }, ['look', 'customised', 'look_css', 'design_md', 'kit_themes']),
    run({ look, accent, ground_hue, care, kits = [] }) {
      const base = LOOKS.looks.find((l) => l.id === look);
      let custom;
      try {
        custom = customise(base, { accent: colourText(accent), groundHue: ground_hue, care: !!care });
      } catch (err) {
        throw new ToolError(/grey/.test(String(err.message)) ? 'accent is nearly grey: give a colour with some saturation, or leave accent out to keep the look\'s own.' : 'accent is not a colour UI-Studio can read (use hex, rgb(), hsl() or oklch()).');
      }
      const { css, design } = buildLook(custom.look);
      return {
        look,
        customised: custom.notes,
        look_css: css,
        design_md: design,
        kit_themes: kits.map((k) => {
          const { file, text, kit } = kitTheme(k, custom.look);
          return { kit: k, file, how: kit.how, text };
        }),
      };
    },
  },
  {
    name: 'theme_from_design_md',
    title: 'Theme from a DESIGN.md',
    description: "Turn a DESIGN.md in Google's format (a brand's file, an export from a design tool, the project's own) into the theme file of one or more component libraries. Its colours are kept as they are, roles it lacks are filled and listed in notes, and every unreadable colour and every mapped text pair below a 4.5:1 contrast ratio is reported in problems for the person to fix. Paste the file's text, front matter included. Nothing is stored.",
    inputSchema: obj({
      design_md: str('The DESIGN.md text, with its YAML front matter (colors, typography, rounded)', { minLength: 10, maxLength: 100000 }),
      kits: arr(str('Kit id', { enum: KIT_IDS }), 'Component libraries to write themes for', { minItems: 1, maxItems: KIT_IDS.length, uniqueItems: true }),
    }, ['design_md', 'kits']),
    outputSchema: obj({
      name: str('The design name from the file'),
      notes: arr(str(''), 'Roles the file lacked and how each was filled'),
      problems: arr(str(''), 'Colours that could not be read, and mapped text pairs under 4.5:1'),
      kit_themes: arr(themeFile, ''),
    }, ['name', 'notes', 'problems', 'kit_themes']),
    run({ design_md, kits }) {
      let parsed;
      try {
        parsed = parseDesign(tidyDesignMd(design_md));
      } catch {
        throw new ToolError('The text could not be read as a DESIGN.md. It needs YAML front matter between --- lines.');
      }
      if (!parsed.fm) {
        const why = parsed.problems.join(' ');
        const line = why.match(/does not parse: (line \d+)/);
        throw new ToolError(line ? `The front matter is not valid YAML at ${line[1]} (a repeated key, a tab or an unclosed quote are the usual causes).` : 'The text has no YAML front matter to read: it must start with a --- line and close with another.');
      }
      const colours = Object.entries(parsed.fm.colors || {});
      const unread = colours.filter(([, v]) => !parseColor(v)).map(([k]) => k);
      if (!colours.length) throw new ToolError('The DESIGN.md has no colors in its front matter, so there is nothing to theme.');
      if (unread.length === colours.length) throw new ToolError(`None of the values under colors is a colour UI-Studio can read (${unread.slice(0, 8).join(', ')}). Write each as a quoted hex value, such as primary: "#0a7d5a".`);
      for (const k of unread) delete parsed.fm.colors[k];
      const { theme, notes } = designTheme(parsed.fm, { id: 'design' });
      const problems = unread.map((k) => `colors.${k} is not a colour UI-Studio can read, so it was left out`);
      const kit_themes = kits.map((k) => {
        const { file, text, kit } = kitTheme(k, theme);
        problems.push(...themeProblems(k, text));
        return { kit: k, file, how: kit.how, text };
      });
      return { name: theme.name, notes, problems, kit_themes };
    },
  },
  {
    name: 'check_color_contrast',
    title: 'Check colour contrast',
    description: 'The WCAG 2.2 contrast ratio between a text or icon colour and the colour behind it, and which thresholds it meets: 4.5:1 for body text (AA), 3:1 for large text and for icons, borders and focus rings (AA), 7:1 and 4.5:1 for the AAA levels. Accepts hex, rgb(), hsl() and oklch(); a translucent foreground is composited over the background. This measures two colours as given, not a rendered page.',
    inputSchema: obj({
      foreground: str('The text or icon colour', { minLength: 3, maxLength: 60 }),
      background: str('The colour behind it (opaque)', { minLength: 3, maxLength: 60 }),
    }, ['foreground', 'background']),
    outputSchema: obj({
      foreground: str('As hex'), background: str('As hex'), ratio: { type: 'number', description: 'The contrast ratio, rounded to two decimals' },
      passes: obj({
        text_aa: { type: 'boolean', description: 'Body text, 4.5:1 (WCAG 1.4.3)' }, large_text_aa: { type: 'boolean', description: 'Large text, 3:1 (WCAG 1.4.3)' },
        non_text_aa: { type: 'boolean', description: 'Icons, borders, focus rings, 3:1 (WCAG 1.4.11)' }, text_aaa: { type: 'boolean', description: 'Body text, 7:1 (WCAG 1.4.6)' }, large_text_aaa: { type: 'boolean', description: 'Large text, 4.5:1 (WCAG 1.4.6)' },
      }, ['text_aa', 'large_text_aa', 'non_text_aa', 'text_aaa', 'large_text_aaa']),
    }, ['foreground', 'background', 'ratio', 'passes']),
    run({ foreground, background }) {
      const f = parseColor(colourText(foreground));
      const b = parseColor(colourText(background));
      if (!f) throw new ToolError('foreground is not a colour UI-Studio can read (use hex, rgb(), hsl() or oklch()).');
      if (!b) throw new ToolError('background is not a colour UI-Studio can read (use hex, rgb(), hsl() or oklch()).');
      if (b.alpha !== undefined && b.alpha < 1) throw new ToolError('background must be opaque: give the colour as it shows after everything behind it.');
      const shown = f.alpha !== undefined && f.alpha < 1 ? composite(f, b) : f;
      const raw = contrastRatio(f, b);
      const ratio = Math.floor(raw * 100) / 100;
      return {
        foreground: toHex(shown), background: toHex(b), ratio,
        passes: { text_aa: raw >= 4.5, large_text_aa: raw >= 3, non_text_aa: raw >= 3, text_aaa: raw >= 7, large_text_aaa: raw >= 4.5 },
      };
    },
  },
  {
    name: 'scan_ui_source',
    title: 'Scan UI source',
    description: "Scan one UI source file (HTML, CSS, JSX, TSX, Vue, Svelte or Astro) with UI-Studio's static rules: accessibility mistakes visible in the source (images without alt text, focus outlines removed with no replacement, positive tabindex, click handlers with no keyboard support, zoom locked, paste blocked), animation with no reduced-motion fallback, generic AI-look patterns (default indigo-violet accents, gradient text, glows, emoji as icons, uniform entrance animation), placeholder or invented copy and buzzwords, and colour and spacing literals that are not tokens. Each hit has a rule id, a level, the line, the snippet, a fix and the WCAG criteria it relates to; accessibility hits come first. The level (gate, soft, advisory, possible) is how UI-Studio's own build process treats the rule, not how serious the problem is: an accessibility hit matters at any level. It reads the text only: nothing is rendered, so contrast as drawn, layout, labels computed by the browser, keyboard use and touch-target size are not checked. The source is not stored.",
    inputSchema: obj({
      source: str('The file text', { minLength: 1, maxLength: 200000 }),
      file_type: str('The kind of file', { enum: Object.keys(LINT_EXT) }),
    }, ['source', 'file_type']),
    outputSchema: obj({
      summary: obj({ gate: { type: 'integer', description: "Hits that would stop UI-Studio's own build" }, soft: { type: 'integer', description: 'Soft tells that need a decision' }, advisory: { type: 'integer', description: 'Reported, never gating' }, possible: { type: 'integer', description: 'Experimental, never counted' }, accessibility: { type: 'integer', description: 'Hits at any level that relate to a WCAG criterion' } }, ['gate', 'soft', 'advisory', 'possible', 'accessibility']),
      by_rule: looseObj('How many hits each rule has, listed or not'),
      hits: arr(obj({
        rule: str(''), level: str('', { enum: ['gate', 'soft', 'advisory', 'possible'] }), title: str(''), line: { type: ['integer', 'null'] },
        snippet: str(''), fix: str(''), wcag: arr(str(''), 'WCAG success criteria it relates to'),
      }, ['rule', 'level', 'title', 'line', 'snippet', 'fix', 'wcag']), 'Accessibility hits first'),
      shown: { type: 'integer', description: 'How many hits are listed (at most 60)' },
      truncated: { type: 'boolean', description: 'True when some hits are only counted in by_rule' },
      not_checked: str('What a static scan cannot see'),
    }, ['summary', 'by_rule', 'hits', 'shown', 'truncated', 'not_checked']),
    async run({ source, file_type }) {
      let all;
      try {
        all = await scanSource({ source, ext: LINT_EXT[file_type], version: VERSION });
      } catch (err) {
        throw err instanceof ScanError ? new ToolError(err.message) : err;
      }
      // A pasted file has no DESIGN.md to take tokens from, so its literals are worth a mention, not a failure.
      for (const h of all) if (TOKEN_RULES.has(h.rule)) h.level = 'advisory';
      const summary = { gate: 0, soft: 0, advisory: 0, possible: 0, accessibility: 0 };
      const by_rule = {};
      for (const h of all) {
        summary[h.level] = (summary[h.level] || 0) + 1;
        if (h.wcag.length) summary.accessibility += 1;
        by_rule[h.rule] = (by_rule[h.rule] || 0) + 1;
      }
      const hits = pickHits(all);
      return { summary, by_rule, hits, shown: hits.length, truncated: hits.length < all.length, not_checked: NOT_CHECKED };
    },
  },
];

const NOAUTH = [{ type: 'noauth' }];

/** The descriptors tools/list returns. Every tool is read-only, idempotent and closed-world. */
export function toolDescriptors() {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    outputSchema: t.outputSchema,
    annotations: { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    securitySchemes: NOAUTH,
    _meta: { securitySchemes: NOAUTH },
  }));
}

/** Run one tool: a CallToolResult, with isError for bad arguments and the tool's own failures. */
export async function callTool(name, args) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return null;
  const input = args ?? {};
  const problems = validate(tool.inputSchema, input);
  if (problems.length) return errorResult(`Invalid arguments: ${problems.join('; ')}.`);
  try {
    const out = await tool.run(input);
    return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
  } catch (err) {
    if (err instanceof ToolError) return errorResult(err.message);
    return errorResult('The tool failed on this input. Nothing was stored; try a smaller or simpler input.');
  }
}

const errorResult = (text) => ({ content: [{ type: 'text', text }], isError: true });
