// CodeMirror 6 editor for the playground (site/playground). Built by scripts/build-playground.mjs
// into site/playground/editor.js; each language's grammar is split into its own chunk and loaded
// the first time that language is picked.
import { EditorState, Compartment, StateEffect, StateField, RangeSetBuilder, RangeSet } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, Decoration, placeholder, gutter, GutterMarker } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { syntaxHighlighting, HighlightStyle, bracketMatching, indentOnInput, indentUnit } from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { setDiagnostics } from '@codemirror/lint';
import { tags as t } from '@lezer/highlight';

const LOADERS = {
  typescript: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true })),
  javascript: () => import('@codemirror/lang-javascript').then((m) => m.javascript()),
  python: () => import('@codemirror/lang-python').then((m) => m.python()),
  go: () => import('@codemirror/lang-go').then((m) => m.go()),
  java: () => import('@codemirror/lang-java').then((m) => m.java()),
  php: () => import('@codemirror/lang-php').then((m) => m.php({ plain: false })),
  ruby: () => Promise.all([import('@codemirror/language'), import('@codemirror/legacy-modes/mode/ruby')]).then(([l, m]) => l.StreamLanguage.define(m.ruby)),
};
const cache = new Map();
const loadLang = (id) => { if (!cache.has(id)) cache.set(id, (LOADERS[id] ?? LOADERS.typescript)().catch((e) => { cache.delete(id); throw e; })); return cache.get(id); };

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier], color: '#c4a7ff' },
  { tag: [t.string, t.special(t.string), t.regexp, t.character], color: '#a5e3a0' },
  { tag: [t.number, t.bool, t.null, t.atom], color: '#ffb27a' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: '#6f7699', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: '#7cc4ff' },
  { tag: [t.typeName, t.className, t.namespace, t.definition(t.typeName)], color: '#ffd479' },
  { tag: [t.propertyName, t.attributeName], color: '#e8eaf6' },
  { tag: [t.definition(t.variableName), t.definition(t.propertyName)], color: '#f3f4ff' },
  { tag: [t.variableName, t.self, t.special(t.variableName)], color: '#e8eaf6' },
  { tag: [t.operator, t.punctuation, t.bracket, t.separator], color: '#9aa0c7' },
  { tag: [t.meta, t.annotation, t.processingInstruction], color: '#f78fb3' },
  { tag: t.invalid, color: '#fb7185' },
]);

const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--code-bg)', color: 'var(--code-fg)', fontSize: '12.5px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '21px', overscrollBehavior: 'contain' },
  '.cm-content': { padding: '16px 0', caretColor: '#fff' },
  '.cm-line': { padding: '0 16px 0 12px' },
  '.cm-gutters': { backgroundColor: 'var(--code-bg)', color: 'rgb(255 255 255 / .28)', border: 'none', borderRight: '1px solid rgb(255 255 255 / .06)' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 6px', minWidth: '32px' },
  '.cm-activeLine': { backgroundColor: 'rgb(255 255 255 / .035)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'rgb(255 255 255 / .7)' },
  '.cm-cursor': { borderLeftColor: '#fff', borderLeftWidth: '2px' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'rgb(147 197 253 / .28) !important' },
  '.cm-matchingBracket': { backgroundColor: 'rgb(255 255 255 / .12)', outline: '1px solid rgb(255 255 255 / .25)', color: 'inherit !important' },
  '.cm-selectionMatch': { backgroundColor: 'rgb(255 255 255 / .08)' },
  '.cm-sevgutter': { width: '14px' },
  '.cm-sevgutter .cm-gutterElement': { display: 'flex', alignItems: 'center', justifyContent: 'flex-end' },
  '.cm-sevdot': { width: '7px', height: '7px', borderRadius: '99px' },
  '.cm-lintRange': { backgroundImage: 'none !important', textDecoration: 'underline wavy', textUnderlineOffset: '4px', textDecorationSkipInk: 'none' },
  '.cm-sq-critical': { textDecorationColor: '#fb7185' },
  '.cm-sq-high': { textDecorationColor: '#fb923c' },
  '.cm-sq-medium': { textDecorationColor: '#fbbf24' },
  '.cm-sq-low, .cm-sq-info': { textDecorationColor: '#7dd3fc' },
  '.cm-tooltip': { border: '1px solid rgb(255 255 255 / .12)', backgroundColor: '#0f1540', color: '#e8eaf6', borderRadius: '12px', overflow: 'hidden', boxShadow: '0 18px 50px -20px rgb(0 0 0 / .8)' },
  '.cm-tooltip-lint': { maxWidth: 'min(440px, 86vw)' },
  '.cm-diagnostic': { padding: '10px 12px', borderLeftWidth: '3px', fontFamily: 'var(--font-sans)', fontSize: '13px', lineHeight: '1.5', whiteSpace: 'normal' },
  '.cm-diagnostic-error': { borderLeftColor: 'var(--sev-e)' },
  '.cm-diagnostic-warning': { borderLeftColor: 'var(--sev-w)' },
  '.cm-diagnostic-info': { borderLeftColor: 'var(--sev-i)' },
  '.cm-diagnosticSource': { fontFamily: 'var(--font-mono)', fontSize: '11px', opacity: '.55', marginTop: '4px' },
  '.cm-diagnosticAction': { font: '600 12px/1 var(--font-sans)', backgroundColor: '#34d399', color: '#04241a', border: '0', borderRadius: '999px', padding: '7px 12px', marginTop: '8px', marginLeft: '0', cursor: 'pointer' },
  '.cm-sevline': { backgroundColor: 'color-mix(in oklab, var(--c) 13%, transparent)', boxShadow: 'inset 2px 0 0 var(--c)' },
  '.cm-sevline.cm-hot': { backgroundColor: 'color-mix(in oklab, var(--c) 30%, transparent)' },
  '.cm-flash': { animation: 'cmflash .9s ease-out' },
  '.cm-panels': { backgroundColor: '#0f1540', color: '#e8eaf6', borderColor: 'rgb(255 255 255 / .1)' },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': { fontSize: '13px' },
  '.cm-placeholder': { color: 'rgb(255 255 255 / .3)' },
}, { dark: true });

// Whole-line tint for each line with a finding, plus a "hot" line (hovered) and a one-off flash.
const setLines = StateEffect.define();
const lineField = StateField.define({
  create: () => ({ lines: new Map(), hot: 0, flash: 0, deco: Decoration.none, dots: RangeSet.empty }),
  update(v, tr) {
    let { lines, hot, flash } = v, changed = false;
    for (const e of tr.effects) if (e.is(setLines)) {
      const n = e.value; changed = true;
      if (n.lines) lines = n.lines;
      if ('hot' in n) hot = n.hot;
      if ('flash' in n) flash = n.flash;
    }
    if (!changed && !tr.docChanged) return v;
    if (!changed) return { ...v, deco: v.deco.map(tr.changes), dots: v.dots.map(tr.changes) };
    const b = new RangeSetBuilder(), g = new RangeSetBuilder(), doc = tr.state.doc;
    for (const ln of [...lines.keys()].sort((x, y) => x - y)) {
      if (ln > doc.lines) continue;
      const cls = 'cm-sevline' + (ln === hot ? ' cm-hot' : '') + (ln === flash ? ' cm-flash' : '');
      b.add(doc.line(ln).from, doc.line(ln).from, Decoration.line({ class: cls, attributes: { style: `--c:${lines.get(ln)}` } }));
      g.add(doc.line(ln).from, doc.line(ln).from, new SevDot(lines.get(ln)));
    }
    return { lines, hot, flash, deco: b.finish(), dots: g.finish() };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

class SevDot extends GutterMarker {
  constructor(color) { super(); this.color = color; }
  eq(o) { return o.color === this.color; }
  toDOM() { const d = document.createElement('span'); d.className = 'cm-sevdot'; d.style.background = this.color; return d; }
}
const sevGutter = gutter({ class: 'cm-sevgutter', markers: (v) => v.state.field(lineField).dots });

const LINT_SEV = { critical: 'error', high: 'error', medium: 'warning', low: 'info', info: 'info' };

export async function createEditor(parent, { doc = '', lang = 'typescript', placeholder: ph = '', onChange, onPaste, onApplyFix }) {
  const language = new Compartment();
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        sevGutter, lineNumbers(), highlightActiveLineGutter(), history(), drawSelection(),
        indentOnInput(), bracketMatching(), closeBrackets(), highlightActiveLine(), highlightSelectionMatches(),
        indentUnit.of('  '), EditorState.tabSize.of(2),
        keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, indentWithTab]),
        syntaxHighlighting(highlight), theme, lineField, language.of([]),
        placeholder(ph),
        EditorView.contentAttributes.of({ 'aria-label': 'Code to analyze', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' }),
        EditorView.updateListener.of((u) => { if (u.docChanged) onChange?.(u.transactions.some((tr) => tr.isUserEvent('input.paste'))); }),
        EditorView.domEventHandlers({ paste: () => { setTimeout(() => onPaste?.()); } }),
      ],
    }),
  });
  let current = null;
  const ed = {
    view,
    get value() { return view.state.doc.toString(); },
    set value(text) { view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 }, scrollIntoView: true }); view.scrollDOM.scrollTop = 0; view.scrollDOM.scrollLeft = 0; },
    get line() { return view.state.doc.lineAt(view.state.selection.main.head).number; },
    async setLang(id) {
      current = id;
      const ext = await loadLang(id);
      if (current === id) view.dispatch({ effects: language.reconfigure(ext) });
    },
    /** findings: querydig Finding[]; colors: severity → CSS color */
    setFindings(findings, colors) {
      const doc = view.state.doc, rank = ['critical', 'high', 'medium', 'low', 'info'], lines = new Map(), sev = new Map();
      const diags = [];
      // Least severe first: where marks overlap, the last one drawn (the most severe) sets the squiggle colour.
      const ordered = [...findings].sort((x, y) => rank.indexOf(y.severity) - rank.indexOf(x.severity));
      for (const f of ordered) {
        if (f.line > doc.lines) continue;
        const l = doc.line(f.line);
        const from = Math.min(l.to, l.from + Math.max(0, f.column - 1));
        const to = Math.max(from + 1, l.from + l.text.trimEnd().length);
        const actions = f.autofix ? [{ name: 'Apply fix', apply: () => onApplyFix?.(f) }] : [];
        diags.push({ from, to: Math.min(to, doc.length), severity: LINT_SEV[f.severity] ?? 'info', markClass: `cm-sq-${f.severity}`, source: `${f.ruleId} · ${f.severity}`, message: `${f.title}. ${f.message.replace(/`/g, '')}${f.fix ? `\nFix: ${f.fix.replace(/`/g, '')}` : ''}`, actions });
        if (!sev.has(f.line) || rank.indexOf(f.severity) < rank.indexOf(sev.get(f.line))) sev.set(f.line, f.severity);
      }
      for (const [ln, s] of sev) lines.set(ln, colors[s]);
      view.dispatch(setDiagnostics(view.state, diags), { effects: setLines.of({ lines, hot: 0, flash: 0 }) });
    },
    hover(ln) { view.dispatch({ effects: setLines.of({ hot: ln || 0 }) }); },
    goToLine(ln, { focus = true } = {}) {
      if (ln > view.state.doc.lines) return;
      const l = view.state.doc.line(ln);
      view.dispatch({
        selection: focus ? { anchor: l.from, head: l.to } : undefined,
        effects: [EditorView.scrollIntoView(l.from, { y: 'center' }), setLines.of({ flash: 0 })],
      });
      requestAnimationFrame(() => view.dispatch({ effects: setLines.of({ flash: ln }) }));
      if (focus) view.focus();
    },
    applyFix(fix) {
      const len = view.state.doc.length;
      if (fix.offset > len) return false;
      view.dispatch({ changes: { from: fix.offset, to: Math.min(len, fix.offset + (fix.deleteLength ?? 0)), insert: fix.insert }, userEvent: 'input.fix' });
      return true;
    },
    focus() { view.focus(); },
  };
  await ed.setLang(lang);
  return ed;
}
