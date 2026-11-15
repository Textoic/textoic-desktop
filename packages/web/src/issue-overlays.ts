import { forEachDiagnostic, linter, setDiagnosticsEffect, type Diagnostic } from "@codemirror/lint";
import { StateEffect, StateField, type ChangeDesc, type Extension } from "@codemirror/state";
import { EditorView, keymap, showTooltip, ViewPlugin, type ViewUpdate } from "@codemirror/view";

/** How long the mouse rests on an issue before its box opens. */
const HOVER_MS = 300;
/** How long the box stays after the mouse leaves the issue and the box, so a slip does not close it. */
const LINGER_MS = 700;

type Hit = { diagnostic: Diagnostic; from: number; to: number };
/** The open issue box. A pinned box (opened by a click) stays until a click elsewhere or Escape. */
type Shown = { pos: number; hits: Hit[]; pinned: boolean };

const showIssues = StateEffect.define<Shown | null>();

const mapShown = (shown: Shown, changes: ChangeDesc): Shown | null => {
  const hits = shown.hits.flatMap((hit) =>
    changes.touchesRange(hit.from, hit.to) ? [] : [{ ...hit, from: changes.mapPos(hit.from, 1), to: changes.mapPos(hit.to, -1) }],
  );
  return hits.length > 0 ? { ...shown, pos: changes.mapPos(shown.pos), hits } : null;
};

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) {
    node.textContent = text;
  }

  return node;
};

const renderIssues = (view: EditorView, shown: Shown) => {
  const list = element("ul", "cm-tooltip-lint cm-issue-box");
  for (const { diagnostic, from, to } of shown.hits) {
    const item = element("li", `cm-diagnostic cm-diagnostic-${diagnostic.severity}`);
    item.append(element("span", "cm-diagnosticText", diagnostic.message));
    for (const action of diagnostic.actions ?? []) {
      const button = element("button", "cm-diagnosticAction", action.name);
      button.type = "button";
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", () => {
        view.dispatch({ effects: showIssues.of(null) });
        action.apply(view, from, to);
      });
      item.append(button);
    }

    list.append(item);
  }

  return list;
};

const shownIssues = StateField.define<Shown | null>({
  create: () => null,
  update: (value, transaction) => {
    for (const effect of transaction.effects) {
      if (effect.is(showIssues)) {
        return effect.value;
      }
    }

    return value && transaction.docChanged ? mapShown(value, transaction.changes) : value;
  },
  provide: (field) =>
    showTooltip.from(field, (shown) => (shown ? { pos: shown.pos, above: true, create: (view) => ({ dom: renderIssues(view, shown) }) } : null)),
});

const sameHits = (a: Hit[], b: Hit[]) => a.length === b.length && a.every((hit, index) => hit.diagnostic === b[index].diagnostic);

const lintChanged = (update: ViewUpdate) => update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(setDiagnosticsEffect)));

/** The text position under the mouse, or null when the mouse is not over text. `side` says which side of the position it is on. */
const textAt = (view: EditorView, x: number, y: number) => {
  const pos = view.posAtCoords({ x, y });
  if (pos === null) {
    return null;
  }

  const coords = view.coordsAtPos(pos);
  const slack = view.defaultCharacterWidth;
  if (!coords || y < coords.top || y > coords.bottom || x < coords.left - slack || x > coords.right + slack) {
    return null;
  }

  return { pos, side: x < coords.left ? -1 : 1 };
};

const covers = (from: number, to: number, pos: number, side: number) =>
  pos >= from && pos <= to && (from === to || ((pos > from || side > 0) && (pos < to || side < 0)));

const hitsAt = (view: EditorView, pos: number, side: number) => {
  const hits: Hit[] = [];
  forEachDiagnostic(view.state, (diagnostic, from, to) => {
    if (covers(from, to, pos, side)) {
      hits.push({ diagnostic, from, to });
    }
  });
  return hits;
};

class IssueHover {
  private hoverTimer = -1;
  private closeTimer = -1;
  private last = { x: 0, y: 0 };

  constructor(private readonly view: EditorView) {
    view.dom.addEventListener("mousemove", this.onMove);
    view.dom.addEventListener("mouseleave", this.onLeave);
    view.dom.addEventListener("mousedown", this.onPress);
    document.addEventListener("mousedown", this.onPressAnywhere, true);
  }

  private get shown() {
    return this.view.state.field(shownIssues);
  }

  private inBox(target: EventTarget | null) {
    return target instanceof Node && Boolean((target instanceof Element ? target : target.parentElement)?.closest(".cm-issue-box"));
  }

  private overShown(shown: Shown, x: number, y: number) {
    const at = textAt(this.view, x, y);
    return at !== null && shown.hits.some(({ from, to }) => covers(from, to, at.pos, at.side));
  }

  private show(shown: Shown | null) {
    this.cancelClose();
    this.view.dispatch({ effects: showIssues.of(shown) });
  }

  private cancelClose() {
    window.clearTimeout(this.closeTimer);
    this.closeTimer = -1;
  }

  private closeSoon() {
    if (this.closeTimer >= 0) {
      return;
    }

    this.closeTimer = window.setTimeout(() => {
      this.closeTimer = -1;
      if (this.shown && !this.shown.pinned) {
        this.show(null);
      }
    }, LINGER_MS);
  }

  private hover = () => {
    this.hoverTimer = -1;
    const shown = this.shown;
    const at = textAt(this.view, this.last.x, this.last.y);
    if (shown?.pinned || !at) {
      return;
    }

    const hits = hitsAt(this.view, at.pos, at.side);
    if (hits.length > 0 && !(shown && sameHits(shown.hits, hits))) {
      this.show({ pos: at.pos, hits, pinned: false });
    }
  };

  private onMove = (event: MouseEvent) => {
    this.last = { x: event.clientX, y: event.clientY };
    if (this.inBox(event.target)) {
      this.cancelClose();
      return;
    }

    const shown = this.shown;
    if (shown && !shown.pinned) {
      if (this.overShown(shown, event.clientX, event.clientY)) {
        this.cancelClose();
      } else {
        this.closeSoon();
      }
    }

    window.clearTimeout(this.hoverTimer);
    this.hoverTimer = window.setTimeout(this.hover, HOVER_MS);
  };

  private onLeave = (event: MouseEvent) => {
    window.clearTimeout(this.hoverTimer);
    if (this.shown && !this.shown.pinned && !this.inBox(event.relatedTarget)) {
      this.closeSoon();
    }
  };

  private onPress = (event: MouseEvent) => {
    if (this.inBox(event.target)) {
      return;
    }

    const at = textAt(this.view, event.clientX, event.clientY);
    const hits = at ? hitsAt(this.view, at.pos, at.side) : [];
    const shown = this.shown;
    if (at && hits.length > 0) {
      this.show({ pos: shown && sameHits(shown.hits, hits) ? shown.pos : at.pos, hits, pinned: true });
    } else if (shown) {
      this.show(null);
    }
  };

  private onPressAnywhere = (event: MouseEvent) => {
    if (this.shown && !(event.target instanceof Node && this.view.dom.contains(event.target))) {
      this.show(null);
    }
  };

  /** New lint results replace the diagnostics; keep the box on the same words if they are still flagged. */
  update(update: ViewUpdate) {
    const shown = this.shown;
    if (!shown || !lintChanged(update)) {
      return;
    }

    const hits = hitsAt(this.view, shown.pos, 1).concat(hitsAt(this.view, shown.pos, -1));
    const unique = hits.filter((hit, index) => hits.findIndex((other) => other.diagnostic === hit.diagnostic) === index);
    queueMicrotask(() => this.show(unique.length > 0 ? { ...shown, hits: unique } : null));
  }

  destroy() {
    window.clearTimeout(this.hoverTimer);
    window.clearTimeout(this.closeTimer);
    this.view.dom.removeEventListener("mousemove", this.onMove);
    this.view.dom.removeEventListener("mouseleave", this.onLeave);
    this.view.dom.removeEventListener("mousedown", this.onPress);
    document.removeEventListener("mousedown", this.onPressAnywhere, true);
  }
}

const closeOnEscape = keymap.of([
  {
    key: "Escape",
    run: (view) => {
      if (!view.state.field(shownIssues)) {
        return false;
      }

      view.dispatch({ effects: showIssues.of(null) });
      return true;
    },
  },
]);

/**
 * The issue box shown on hover. It replaces @codemirror/lint's own hover box, which opens at the start of the issue
 * and closes the moment the mouse slips off. This one opens where the mouse is, waits before closing, and a click
 * on an issue pins it open.
 */
export const issueHover: Extension = [
  linter(null, { tooltipFilter: () => [] }),
  shownIssues,
  ViewPlugin.fromClass(IssueHover),
  closeOnEscape,
  EditorView.baseTheme({
    ".cm-tooltip-hover:has(> .cm-tooltip-lint:empty)": { display: "none" },
  }),
];

type Mark = { top: number; from: number; severity: Diagnostic["severity"] };

const rank: Record<Diagnostic["severity"], number> = { hint: 0, info: 1, warning: 2, error: 3 };

/** Where a document position sits in the scroller's content, in pixels. Lines outside the viewport use CodeMirror's height estimate. */
const heightOf = (view: EditorView, pos: number) => {
  const block = view.lineBlockAt(pos);
  const share = block.length > 0 ? (pos - block.from) / block.length : 0;
  return block.top + share * block.height;
};

class IssueRuler {
  private readonly dom = element("div", "cm-issue-ruler");

  constructor(private readonly view: EditorView) {
    view.dom.appendChild(this.dom);
    this.dom.addEventListener("mousedown", this.onPress);
    this.schedule();
  }

  update(update: ViewUpdate) {
    if (update.docChanged || update.geometryChanged || update.heightChanged || lintChanged(update)) {
      this.schedule();
    }
  }

  private schedule() {
    this.view.requestMeasure({ key: this, read: (view) => this.measure(view), write: (layout) => this.draw(layout) });
  }

  private measure(view: EditorView) {
    const scroller = view.scrollDOM;
    const track = scroller.clientHeight;
    const content = Math.max(scroller.scrollHeight, 1);
    const documentOffset = view.documentTop - scroller.getBoundingClientRect().top + scroller.scrollTop;
    const marks = new Map<number, Mark>();
    forEachDiagnostic(view.state, (diagnostic, from) => {
      const top = Math.min(track - 3, Math.round(((documentOffset + heightOf(view, from)) / content) * track));
      const bucket = Math.floor(top / 3);
      const known = marks.get(bucket);
      if (!known || rank[diagnostic.severity] > rank[known.severity]) {
        marks.set(bucket, { top, from: known?.from ?? from, severity: diagnostic.severity });
      }
    });
    return { marks: [...marks.values()], top: scroller.offsetTop, height: track, width: Math.max(scroller.offsetWidth - scroller.clientWidth, 10) };
  }

  private draw({ marks, top, height, width }: { marks: Mark[]; top: number; height: number; width: number }) {
    Object.assign(this.dom.style, { top: `${top}px`, height: `${height}px`, width: `${width}px` });
    this.dom.replaceChildren(
      ...marks.map(({ top: y, from, severity }) => {
        const mark = element("div", `cm-issue-mark cm-issue-mark-${severity}`);
        mark.style.top = `${y}px`;
        mark.dataset.from = String(from);
        return mark;
      }),
    );
  }

  private onPress = (event: MouseEvent) => {
    const from = event.target instanceof HTMLElement ? event.target.dataset.from : undefined;
    if (from === undefined) {
      return;
    }

    event.preventDefault();
    const pos = Number(from);
    this.view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    this.view.focus();
  };

  destroy() {
    this.dom.remove();
  }
}

/** Marks on the scrollbar where issues are, in their underline colour, like the overview ruler in VS Code. Click a mark to go there. */
export const issueRuler: Extension = [
  ViewPlugin.fromClass(IssueRuler),
  EditorView.baseTheme({
    ".cm-issue-ruler": { position: "absolute", right: "0", pointerEvents: "none", zIndex: "5" },
    ".cm-issue-mark": { position: "absolute", left: "0", right: "0", height: "3px", opacity: "0.85", pointerEvents: "auto", cursor: "pointer" },
    ".cm-issue-mark:hover": { opacity: "1", transform: "scaleY(1.6)" },
    ".cm-issue-mark-error": { backgroundColor: "var(--bad)" },
    ".cm-issue-mark-warning": { backgroundColor: "var(--warn)" },
    ".cm-issue-mark-info": { backgroundColor: "var(--ok)" },
    ".cm-issue-mark-hint": { backgroundColor: "var(--muted)" },
  }),
];
