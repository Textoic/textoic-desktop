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

const rulerWidth = 12;
const minimumThumb = 24;
const markHeight = 3;

type Track = {
  height: number;
  range: number;
  thumb: number;
  travel: number;
};

const trackOf = (scroller: HTMLElement): Track => {
  const height = scroller.clientHeight;
  const range = Math.max(scroller.scrollHeight - height, 0);
  const share = (height * height) / Math.max(scroller.scrollHeight, 1);
  const thumb =
    range === 0 ? height : Math.min(height, Math.max(minimumThumb, share));
  return { height, range, thumb, travel: height - thumb };
};

const thumbTopAt = (track: Track, scrollTop: number) =>
  track.range === 0
    ? 0
    : (Math.min(Math.max(scrollTop, 0), track.range) / track.range) *
      track.travel;

const scrollTopAt = (track: Track, thumbTop: number) =>
  track.travel === 0 ? 0 : (thumbTop / track.travel) * track.range;

type RulerLayout = {
  marks: Mark[];
  top: number;
  height: number;
  thumbTop: number;
  thumbHeight: number;
};

class IssueRuler {
  private readonly dom = document.createElement("div");
  private readonly thumb = document.createElement("div");
  private drag: { y: number; scrollTop: number } | null = null;

  constructor(private readonly view: EditorView) {
    this.dom.className = "cm-issue-ruler";
    this.thumb.className = "cm-issue-thumb";
    view.dom.appendChild(this.dom);
    this.dom.addEventListener("mousedown", this.onPress);
    this.dom.addEventListener("wheel", this.onWheel, { passive: true });
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
    this.schedule();
  }

  update(update: ViewUpdate) {
    if (
      update.docChanged ||
      update.geometryChanged ||
      update.heightChanged ||
      lintChanged(update)
    ) {
      this.schedule();
    }
  }

  private schedule() {
    this.view.requestMeasure({
      key: this,
      read: (view) => this.measure(view),
      write: (layout) => this.draw(layout),
    });
  }

  private measure(view: EditorView): RulerLayout {
    const scroller = view.scrollDOM;
    const track = trackOf(scroller);
    const documentOffset =
      view.documentTop -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop;
    const markAt = (from: number) => {
      const centred = documentOffset + heightOf(view, from) - track.height / 2;
      const middle = thumbTopAt(track, centred) + track.thumb / 2;
      return Math.round(
        Math.min(Math.max(middle - markHeight / 2, 0), track.height - markHeight),
      );
    };
    return {
      marks: marksOf(view, markAt),
      top: scroller.offsetTop,
      height: track.height,
      thumbTop: thumbTopAt(track, scroller.scrollTop),
      thumbHeight: track.range === 0 ? 0 : track.thumb,
    };
  }

  private draw({ marks, top, height, thumbTop, thumbHeight }: RulerLayout) {
    Object.assign(this.dom.style, {
      top: `${top}px`,
      height: `${height}px`,
      width: `${rulerWidth}px`,
    });
    Object.assign(this.thumb.style, {
      top: `${thumbTop}px`,
      height: `${thumbHeight}px`,
    });
    this.dom.replaceChildren(
      this.thumb,
      ...marks.map(({ top: y, from, severity }) => {
        const mark = document.createElement("div");
        mark.className = `cm-issue-mark cm-issue-mark-${severity}`;
        mark.style.top = `${y}px`;
        mark.dataset.from = String(from);
        return mark;
      }),
    );
  }

  private onScroll = () => this.schedule();

  private onWheel = (event: WheelEvent) => {
    this.view.scrollDOM.scrollBy({ top: event.deltaY, left: event.deltaX });
  };

  private onPress = (event: MouseEvent) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    const from =
      event.target instanceof HTMLElement ? event.target.dataset.from : null;
    if (from != null) {
      this.jumpTo(Number(from));
      return;
    }
    if (event.target !== this.thumb) {
      this.pageTo(event.clientY);
    }
    this.startDrag(event.clientY);
  };

  private jumpTo(pos: number) {
    this.view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
    this.view.focus();
  }

  private pageTo(clientY: number) {
    const scroller = this.view.scrollDOM;
    const track = trackOf(scroller);
    const y = clientY - this.dom.getBoundingClientRect().top;
    scroller.scrollTop = scrollTopAt(track, y - track.thumb / 2);
  }

  private startDrag(clientY: number) {
    this.drag = { y: clientY, scrollTop: this.view.scrollDOM.scrollTop };
    this.dom.classList.add("cm-issue-ruler-dragging");
    window.addEventListener("mousemove", this.onDrag);
    window.addEventListener("mouseup", this.endDrag);
  }

  private onDrag = (event: MouseEvent) => {
    if (this.drag == null) {
      return;
    }
    const scroller = this.view.scrollDOM;
    const track = trackOf(scroller);
    const moved = scrollTopAt(track, event.clientY - this.drag.y);
    scroller.scrollTop = this.drag.scrollTop + moved;
  };

  private endDrag = () => {
    this.drag = null;
    this.dom.classList.remove("cm-issue-ruler-dragging");
    window.removeEventListener("mousemove", this.onDrag);
    window.removeEventListener("mouseup", this.endDrag);
  };

  destroy() {
    this.endDrag();
    this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
    this.dom.remove();
  }
}

const marksOf = (view: EditorView, markAt: (from: number) => number) => {
  const marks = new Map<number, Mark>();
  forEachDiagnostic(view.state, (diagnostic, from) => {
    const top = markAt(from);
    const bucket = Math.floor(top / markHeight);
    const known = marks.get(bucket);
    if (
      known == null ||
      rank[diagnostic.severity] > rank[known.severity]
    ) {
      marks.set(bucket, {
        top,
        from: known?.from ?? from,
        severity: diagnostic.severity,
      });
    }
  });
  return [...marks.values()];
};

/** Marks where issues are, in their underline colour, on a scrollbar the ruler draws itself, like the overview ruler in VS Code. Marks and the thumb share one scale, so after a click on a mark the thumb sits on it. Click a mark to go there, drag the thumb or click the track to scroll. Same as textoic.com's. */
export const issueRuler: Extension = [
  ViewPlugin.fromClass(IssueRuler),
  EditorView.baseTheme({
    "& .cm-scroller": {
      scrollbarWidth: "none",
      paddingRight: `${rulerWidth}px`,
    },
    "& .cm-scroller::-webkit-scrollbar": { display: "none" },
    ".cm-issue-ruler": {
      position: "absolute",
      right: "0",
      zIndex: "5",
      cursor: "default",
      userSelect: "none",
    },
    ".cm-issue-thumb": {
      position: "absolute",
      left: "0",
      right: "0",
      borderRadius: "3px",
      backgroundColor: "color-mix(in srgb, currentColor 18%, transparent)",
    },
    ".cm-issue-ruler:hover .cm-issue-thumb, .cm-issue-ruler-dragging .cm-issue-thumb":
      {
        backgroundColor: "color-mix(in srgb, currentColor 30%, transparent)",
      },
    ".cm-issue-mark": {
      position: "absolute",
      left: "2px",
      right: "2px",
      height: `${markHeight}px`,
      opacity: "0.85",
      cursor: "pointer",
    },
    ".cm-issue-mark:hover": { opacity: "1", transform: "scaleY(1.6)" },
    ".cm-issue-mark-error": { backgroundColor: "var(--bad)" },
    ".cm-issue-mark-warning": { backgroundColor: "var(--warn)" },
    ".cm-issue-mark-info": { backgroundColor: "var(--ok)" },
    ".cm-issue-mark-hint": { backgroundColor: "var(--muted)" },
  }),
];
