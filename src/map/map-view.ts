import cytoscape, { type Core, type NodeCollection, type NodeSingular } from "cytoscape";
import fcose from "cytoscape-fcose";
import type { History, NodePosition, ScenarioChange, Snapshot } from "../domain/types";
import { bannerText } from "../db/markings";
import { NETWORK_LABEL_NOTE, networkMarkingFilterKey, networkMarkingLabel } from "../domain/network-markings";
import { button, el, option } from "../ui/dom";
import {
  buildGraph,
  type Chain,
  filterGraph,
  type Graph,
  type GraphEdge,
  type GraphNode,
  type GraphOrigin,
  type MapEntity,
  type MapFilter,
  nodeId,
  summarize,
  traceChain,
} from "./graph";
import { frameWithBanner, layoutFrame, type FrameContent, type FrameLayout } from "./export";
import { keyColor, type MapKey } from "./key";
import { MAP_BACKGROUND, mapStyle } from "./style";
import { svgDocument } from "./svg";
import { sceneFromMap } from "./svg-scene";
import { applyScenario, type Comparison, compareScenario } from "../scenario/scenario";
import { inventoryRecords, searchEntities } from "../ui/relations";
import type { FindRecord } from "../ui/atlas-find";
import type { EntityType } from "../ui/forms";
import { focusGraph, type FocusRequest } from "./focus";
import { createViewpoint, resolveViewpoint, type Viewpoint } from "./viewpoint";
import type { ExchangeTable } from "../domain/assessment-context";
import { planRouteOffsets } from "./route-offset";
import { scenarioProposals, type ProposalListState } from "./scenario-proposals";
import "./market.css";

cytoscape.use(fcose);

type View = { readonly kind: "as-is" } | { readonly kind: "to-be" | "compare"; readonly scenarioId: number };
const dependencyTerms = {
  "as-is": { count: "recorded dependencies", legend: "Recorded dependencies", empty: "No dependencies recorded." },
  "to-be": {
    count: "proposed dependencies",
    legend: "Proposed dependencies",
    empty: "No dependencies in the proposal.",
  },
  compare: {
    count: "dependency representations",
    legend: "Recorded and proposed dependencies",
    empty: "No recorded or proposed dependencies.",
  },
} as const;
export interface MapViewState {
  readonly view: View;
  readonly filter: MapFilter;
  readonly chainRoot: string | null;
  readonly selectedNode?: string | null;
  readonly foundational: boolean;
  readonly zoom: number;
  readonly pan: { x: number; y: number };
  readonly focus: FocusRequest | null;
  /** The unfocused scope to which this particular focused navigation entry returns. */
  readonly focusReturn?: MapViewState | null;
  readonly proposals?: ProposalListState;
}

export interface MapViewContext {
  snapshot(): Snapshot;
  describeProposal: (change: ScenarioChange, all: readonly ScenarioChange[]) => string;
  /** Open a tapped node in the editor. */
  open(entity: EntityType, id: number): void;
  resolveNavigation?(): Promise<boolean>;
  navigationAborted?(): void;
  inspectDependency?(consumer: number, provider: number, projected: Snapshot, readOnly: boolean): void;
  projectionChanged?(origin: GraphOrigin | null, previous: MapViewState): void;
  scopeChanged?(origin: GraphOrigin | null): void;
  inspectProposal?(change: ScenarioChange, previous: MapViewState): void;
  saveView?(): void;
  /**
   * Save where nodes sit: the map's only write, made by the caller through the repository (CONV-002).
   * `history` says how it enters undo: a drag or Re-layout is its own step, placing a new node merges
   * into the edit that added it, and the first layout of an opened dataset is not undoable.
   */
  savePositions(
    positions: readonly NodePosition[],
    history: History,
    origin: { readonly sessionId: number; readonly revision: number },
  ): void;
  /** Open a scenario in the editor (a tapped service the scenario adds). */
  openScenario(id: number): void;
  /** Inspect one projected map node without opening the baseline editor. */
  inspectNode(
    node: GraphNode,
    view: { readonly kind: "to-be" | "compare"; readonly scenarioId: number },
    projected: Snapshot,
    comparison: Comparison | null,
  ): void;
  /** Resolve a pending editor draft before freezing the capture. */
  resolveCapture(): Promise<"capture" | "cancel">;
  /** Identity and save checkpoint of the source about to be captured. */
  captureSource(): { sessionId: number; name: string; revision: number; unsaved: boolean };
  /** Hand a completed capture to the caller using the name frozen with its source. */
  saveImage(image: Blob, extension: "png" | "svg", capturedName: string): void;
  exchangeIdentities(table: ExchangeTable): ReadonlyMap<string, string>;
}

export interface MapView {
  readonly element: HTMLElement;
  findRecords(): readonly FindRecord[];
  /** Apply repository changes to the drawn map, placing new nodes without moving the rest. */
  refresh(): void;
  /** Draw a (new or reopened) dataset at its saved positions, laying out only what has none. */
  reset(): void;
  /** Wait for the layout write queued by the current command, if any. */
  settlePendingPlacement(): Promise<void>;
  /** Return to As-Is while retaining the current viewport and compatible filters. */
  showAsIs(): void;
  /** Re-identify a selected node against the current projection after a committed edit. */
  inspectOrigin(origin: GraphOrigin): boolean;
  revealOrigin(origin: GraphOrigin): boolean;
  revealDependency(consumer: number, provider: number): boolean;
  selectedOrigin(): GraphOrigin | null;
  selectOrigin(origin: GraphOrigin): "selected" | "hidden" | "absent";
  captureView(): MapViewState;
  restoreView(state: MapViewState): void;
  captureViewpoint(): Viewpoint;
  restoreViewpoint(view: Viewpoint): boolean;
  assessmentView(includeMap: boolean, includePathScope?: boolean): AssessmentMapView;
  reveal(entity: MapEntity, id: number): void;
  /** Select a focus subject without changing the viewport or the current map question. */
  select(entity: MapEntity, id: number): void;
}

export interface AssessmentMapView {
  readonly scopeNotes?: readonly string[];
  readonly view: MapViewState["view"];
  readonly snapshot: Snapshot;
  readonly visibleNodes: ReadonlySet<string>;
  readonly visibleDependencies: ReadonlySet<string>;
  readonly hiddenFoundationalDependencies?: ReadonlySet<string>;
  readonly svg: string | null;
}

// Readable on-screen label sizes, in pixels (WORK-018). Service labels smaller than this are
// unreadable smudges when the whole map is fitted, so they are hidden until hovered, highlighted or
// zoomed into; network and CDS labels grow as the map zooms out so the structure stays readable.
const MIN_SERVICE_LABEL_PX = 12;
const MIN_NETWORK_LABEL_PX = 14;
const MIN_CDS_LABEL_PX = 12;

// Margin around the drawable map area; controls occupy their own row.
const FIT_MARGIN = 24;
const ROUTE_OFFSET_BUDGET = 250_000;

const LAYOUT = {
  name: "fcose",
  animate: false,
  nodeDimensionsIncludeLabels: true,
  packComponents: true,
  idealEdgeLength: () => 60,
  // Pull networks together so the whole map reads at the zoom Fit chooses.
  gravity: 0.8,
  gravityCompound: 4,
  gravityRangeCompound: 1,
  gravityRange: 2.5,
  nodeRepulsion: () => 4500,
  nodeSeparation: 50,
  // Services with no visible links pack into a grid inside their network (layout spike).
  tilingPaddingVertical: 24,
  tilingPaddingHorizontal: 24,
} satisfies fcose.FcoseLayoutOptions;

// Lay out without links to foundational services, shown or not: they turn every network into a
// hub (layout spike), and showing them later must not move anything.
const laidOut = (cy: Core) => cy.elements().not(".to-foundational");

/** Lay out every node from scratch: a new dataset, or Re-layout. */
function layoutAll(cy: Core): void {
  if (cy.nodes().empty()) return;
  const options = { ...LAYOUT, quality: "default", randomize: true } satisfies fcose.FcoseLayoutOptions;
  laidOut(cy).layout(options).run();
  clearOfNetworks(cy.nodes(".cds"));
}

/**
 * A CDS sits between networks, never on top of one. fcose occasionally lands a CDS that joins three
 * networks inside a network's box; move each such CDS the shortest way out of every box it overlaps.
 */
function clearOfNetworks(cds: NodeCollection): void {
  const margin = 16;
  cds.forEach((c) => {
    for (let pass = 0; pass < 6; pass++) {
      const at = c.boundingBox({ includeLabels: false });
      const box = c
        .cy()
        .nodes(".network")
        .map((n) => n.boundingBox({ includeLabels: false }))
        .find((b) => at.x1 < b.x2 + margin && b.x1 - margin < at.x2 && at.y1 < b.y2 + margin && b.y1 - margin < at.y2);
      if (!box) return;
      const moves = [
        { x: box.x1 - margin - at.x2, y: 0 },
        { x: box.x2 + margin - at.x1, y: 0 },
        { x: 0, y: box.y1 - margin - at.y2 },
        { x: 0, y: box.y2 + margin - at.y1 },
      ].sort((a, b) => Math.abs(a.x) + Math.abs(a.y) - (Math.abs(b.x) + Math.abs(b.y)));
      const move = moves[0];
      if (move) c.shift(move);
    }
  });
}

/**
 * Place `fresh` nodes and pin every other placed node where it is (decomposition Q-022). Compound
 * networks follow their services, so only leaves are pinned. fcose turns off tiling and packing
 * whenever constraints are given.
 */
function place(cy: Core, fresh: NodeCollection): void {
  const fixed = cy
    .nodes()
    .filter((n) => !n.isParent() && !fresh.contains(n))
    .nodes()
    .map((n) => ({ nodeId: n.id(), position: { ...n.position() } }));
  const options = {
    ...LAYOUT,
    // Starting from current positions needs fcose's "proof" quality.
    quality: "proof",
    randomize: false,
    ...(fixed.length > 0 ? { fixedNodeConstraint: fixed } : {}),
  } satisfies fcose.FcoseLayoutOptions;
  laidOut(cy).layout(options).run();
  // fcose keeps fixed nodes in place relative to each other but may shift the whole result; undo
  // that shift so nothing already placed moves at all.
  const anchor = fixed[0];
  if (!anchor) return;
  const now = cy.getElementById(anchor.nodeId).position();
  const shift = { x: anchor.position.x - now.x, y: anchor.position.y - now.y };
  fresh.forEach((n) => {
    if (!n.isParent()) n.shift(shift);
  });
  for (const f of fixed) cy.getElementById(f.nodeId).position(f.position);
  clearOfNetworks(fresh.filter(".cds"));
}

export function createMapView(ctx: MapViewContext): MapView {
  const canvas = el("div", { class: "map-canvas", "data-testid": "map-canvas" });
  const emptyMessage = el("span", {}, "Add a network to start the map.");
  const clearFilters = button("Clear map filters", () => {
    void changeScope({}, showFoundational);
  });
  // The message overlays the canvas without intercepting node input; its recovery action is interactive.
  clearFilters.style.pointerEvents = "auto";
  clearFilters.hidden = true;
  const empty = el("div", { class: "map-empty", "data-testid": "map-empty", role: "status" }, emptyMessage);
  const summary = el("p", { class: "sr-only", "data-testid": "map-summary", "aria-live": "polite" });
  const stageTitle = el("h2", { class: "map-stage-title" }, "Network landscape");
  const counts = el("p", { class: "map-counts", "data-testid": "map-counts" });
  const scope = el("p", { class: "map-scope", "data-testid": "map-scope", "aria-live": "polite" });
  let scopeEntries: readonly string[] = [];
  let scopeNotes: readonly string[] = [];
  const key = (kind: MapKey, label: string) => {
    const sample = el("span", { class: "map-key-sample", "data-key": kind }, label);
    sample.style.setProperty("--key-color", keyColor(kind));
    return sample;
  };
  const unresolvedKey = key("unresolved", "Unresolved former-CDS route");
  const regionList = el("ul", { class: "map-region-list", "aria-label": "Network regions in scope" });
  const readingCaveat = el("p");
  const legend = el(
    "div",
    { class: "map-legend", "data-testid": "map-legend", role: "group", "aria-label": "Map legend" },
    key("service", "Service"),
    key("cds", "CDS gateway"),
    key("local", "Arrows: consumer → provider"),
    key("via-cds", "Via CDS"),
    key("cross-domain", "Cross-network, no CDS recorded"),
    key("external", "External"),
    unresolvedKey,
    el("details", { class: "map-reading-notes" }, el("summary", {}, "Reading the map"), regionList, readingCaveat),
  );
  const exportStatus = el("p", { class: "map-feedback", "data-testid": "map-export-status", role: "status" });
  // As-Is, a To-Be scenario, or one map comparing a scenario with As-Is (WORK-013).
  const viewSelect = el("select", { id: "map-view" });
  viewSelect.addEventListener("change", () => {
    const [kind, id] = viewSelect.value.split(":");
    const requested: View =
      kind === "to-be" || kind === "compare" ? { kind, scenarioId: Number(id) } : { kind: "as-is" };
    viewSelect.value = view.kind === "as-is" ? "as-is" : `${view.kind}:${String(view.scenarioId)}`;
    void guardedMapChange(() => {
      if (
        requested.kind !== "as-is" &&
        !ctx.snapshot().scenarios.some((scenario) => scenario.id === requested.scenarioId)
      ) {
        ctx.navigationAborted?.();
        return;
      }
      const prior = captureView();
      const origin = selectedOrigin();
      view = requested;
      switchView(false);
      const current = origin && resolveOrigin(origin);
      if (current && cy.getElementById(current.data.id).visible()) {
        selectedNode = current.data.id;
        applyView();
      }
      ctx.projectionChanged?.(origin, prior);
    });
  });
  const metrics = el("p", { class: "scenario-metrics", "data-testid": "scenario-metrics" });
  metrics.hidden = true;
  const proposals = scenarioProposals(ctx.describeProposal, (change) => {
    void guardedMapChange(() => {
      const current = ctx
        .snapshot()
        .scenarioChanges.find(
          (row) => row.id === change.id && row.scenarioId === change.scenarioId && row.kind === change.kind,
        );
      if (current && view.kind === "compare" && view.scenarioId === current.scenarioId)
        ctx.inspectProposal?.(current, captureView());
      else ctx.navigationAborted?.();
    });
  });
  const foundationalBox = el("input", { type: "checkbox" });
  const foundationalLabel = el("span", {});
  foundationalBox.addEventListener("change", () => {
    void changeScope(filter, foundationalBox.checked);
  });
  const filterNetwork = el("select", { id: "map-filter-network" });
  const filterMarking = el("select", { id: "map-filter-marking" });
  const filterCategory = el("select", { id: "map-filter-category" });
  const filterOrg = el("select", {
    id: "map-filter-org",
    title: "Services this organization provides, supports or consumes",
  });
  const scopeSelects = [filterNetwork, filterCategory, filterOrg, filterMarking];
  for (const select of scopeSelects) {
    select.addEventListener("change", () => {
      void changeScope(readFilter(), showFoundational);
    });
  }
  // Find a node by name: pick from the suggestions (or type a full name) and press Enter.
  const findOptions = el("datalist", { id: "map-find-options" });
  const findBox = el("input", { id: "map-find", type: "search", autocomplete: "off", placeholder: "Find on map" });
  let findPage = 0;
  const findResults = el("div", { "data-testid": "find-results", class: "find-results", "aria-live": "polite" });
  findBox.addEventListener("input", () => {
    findPage = 0;
    renderFindResults();
  });
  findBox.addEventListener("focus", renderFindResults);
  findBox.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void find(findBox.value);
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!findResults.hasChildNodes()) renderFindResults();
      findResults.querySelector<HTMLButtonElement>("li button")?.focus();
    }
    if (event.key === "Escape") {
      event.preventDefault();
      findResults.replaceChildren();
    }
  });
  findResults.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      findBox.focus();
      findResults.replaceChildren();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const controls = [...findResults.querySelectorAll<HTMLButtonElement>("li button")];
    const current = controls.indexOf(document.activeElement as HTMLButtonElement);
    if (current < 0) return;
    event.preventDefault();
    const index = current + (event.key === "ArrowDown" ? 1 : -1);
    if (index < 0) findBox.focus();
    else controls[Math.min(index, controls.length - 1)]?.focus();
  });
  // The label sits beside its list, not around it, so the list's name is just the label.
  const filterLabel = (text: string, select: HTMLSelectElement) =>
    el("span", { class: "map-filter" }, el("label", { for: select.id }, text), select);
  const fit = button("Fit map", () => {
    fitMap();
  });
  function zoomBy(factor: number): void {
    cy.zoom({
      level: Math.max(cy.minZoom(), Math.min(cy.maxZoom(), cy.zoom() * factor)),
      renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 },
    });
    updateZoomControls();
  }
  const zoomOut = button(
    "−",
    () => {
      zoomBy(1 / 1.4);
    },
    { "aria-label": "Zoom out", title: "Zoom out" },
  );
  const zoomIn = button(
    "+",
    () => {
      zoomBy(1.4);
    },
    { "aria-label": "Zoom in", title: "Zoom in" },
  );
  function updateZoomControls(): void {
    zoomOut.disabled = !empty.hidden || cy.zoom() <= cy.minZoom();
    zoomIn.disabled = !empty.hidden || cy.zoom() >= cy.maxZoom();
  }
  const exportPng = button("Capture", () => {
    void exportView();
  });
  const exportSvg = button("Export SVG", () => {
    void exportVector();
  });
  const relayout = button("Re-layout", () => {
    // There is no undo yet (WORK-015), so ask first.
    if (!window.confirm("Re-layout moves every node and replaces your arrangement. Continue?")) return;
    withAllLabels(() => {
      layoutAll(cy);
    });
    fitMap();
    persist("own");
  });
  exportPng.title = "Capture the current map as PNG";
  const filtersTitle = el("summary", {}, "Filters");
  const filtersPanel = el(
    "details",
    { class: "map-filter-panel" },
    filtersTitle,
    el(
      "div",
      { class: "map-tools", role: "group", "aria-label": "Filter the map" },
      filterLabel("Network", filterNetwork),
      filterLabel("Network marking", filterMarking),
      filterLabel("Category", filterCategory),
      filterLabel("Organization", filterOrg),
      el("label", { class: "map-toggle" }, foundationalBox, foundationalLabel),
    ),
  );
  const layoutOptions = el("div", { class: "map-command-list" }, relayout);
  const captureOptions = el(
    "div",
    { class: "map-command-list" },
    exportSvg,
    ...(ctx.saveView
      ? [
          button("Save view", () => {
            ctx.saveView?.();
          }),
        ]
      : []),
  );
  const layoutPanel = el("details", { class: "map-layout-panel" }, el("summary", {}, "Layout"), layoutOptions);
  const capturePanel = el(
    "details",
    { class: "map-capture-panel" },
    el("summary", { title: "Capture options" }, el("span", { class: "sr-only" }, "Capture options")),
    captureOptions,
  );
  function addLocalClose(panel: HTMLDetailsElement, host: Element, label: string): void {
    host.append(
      button(
        "Close",
        () => {
          panel.open = false;
          panel.querySelector("summary")?.focus({ preventScroll: true });
        },
        { class: "map-local-close", "aria-label": label },
      ),
    );
  }
  const filterOptions = filtersPanel.querySelector(".map-tools");
  if (filterOptions) addLocalClose(filtersPanel, filterOptions, "Close filters");
  addLocalClose(layoutPanel, layoutOptions, "Close layout");
  addLocalClose(capturePanel, captureOptions, "Close capture options");
  addLocalClose(proposals.element, proposals.body, "Close proposed changes");
  const readingNotes = legend.querySelector("details");
  if (readingNotes) addLocalClose(readingNotes, readingNotes, "Close map reading notes");
  const toolbar = el(
    "div",
    { class: "map-toolbar" },
    el("div", { class: "map-stage-heading" }, stageTitle, counts),
    el(
      "div",
      { class: "map-tools map-primary-tools" },
      el(
        "span",
        { class: "map-filter map-perspective" },
        el("label", { class: "sr-only", for: viewSelect.id }, "View"),
        viewSelect,
      ),
      el(
        "span",
        { class: "map-filter map-discovery" },
        el("label", { class: "sr-only", for: findBox.id }, "Find on map"),
        findBox,
        findOptions,
      ),
      filtersPanel,
      layoutPanel,
      el("div", { class: "map-capture-tools" }, exportPng, capturePanel),
    ),
    metrics,
  );
  const element = el(
    "section",
    { class: "map-area", "data-testid": "map-area", "aria-label": "Map" },
    toolbar,
    findResults,
    canvas,
    proposals.element,
    empty,
    summary,
    el(
      "div",
      { class: "map-key" },
      el("div", { class: "map-zoom-tools", role: "group", "aria-label": "Map zoom" }, zoomOut, fit, zoomIn),
      scope,
      legend,
      exportStatus,
    ),
  );

  // The search input and its results are one transient surface. Outside dismissal
  // leaves the query intact and never steals focus from the next action.
  const dismissOutsideFind = (event: Event) => {
    const target = event.target;
    if (target instanceof Node && !findBox.contains(target) && !findResults.contains(target))
      findResults.replaceChildren();
  };
  element.ownerDocument.addEventListener("pointerdown", dismissOutsideFind, true);
  element.ownerDocument.addEventListener("focusin", dismissOutsideFind);

  // "preset" keeps Cytoscape from running its default grid layout while the container is still detached.
  // chainRoot owns admitted selection. Native Cytoscape selection would happen before the
  // asynchronous draft decision and could change the visible selection even after Stay.
  const cy = cytoscape({
    container: canvas,
    style: mapStyle,
    layout: { name: "preset" },
    minZoom: 0.1,
    maxZoom: 4,
    autounselectify: true,
  });
  let needsFit = false;
  let showFoundational = false;
  let snapshot: Snapshot | null = null;
  let graph: Graph = { nodes: [], edges: [] };
  let positions: readonly NodePosition[] = [];
  /** The node whose chain is highlighted (decomposition CAP-005), if any. */
  let chainRoot: string | null = null;
  let selectedNode: string | null = null;
  let filter: MapFilter = {};
  let view: View = { kind: "as-is" };
  let comparison: Comparison | null = null;
  let focus: FocusRequest | null = null;
  let focusReturn: MapViewState | null = null;
  let focusNotice = "";
  let navigationIntent = 0;
  let detailedRegionHeadings = false;
  let pendingVisibleNode: string | null = null;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let endTraceReveal: (() => void) | null = null;

  // Fade a stationary halo on the displayed dependency segments. The underlying
  // stroke, arrow and coordinates retain their recorded meaning throughout.
  function revealTrace(): void {
    if (reducedMotion.matches || !focus || focus.kind === "network-connections") return;
    const edges = cy.edges(":visible");
    if (edges.empty()) return;
    const start = performance.now();
    let frame = 0;
    endTraceReveal = () => {
      cancelAnimationFrame(frame);
      edges.removeStyle("underlay-opacity");
      endTraceReveal = null;
    };
    const paint = (now: number): void => {
      const remaining = 1 - (now - start) / 600;
      if (remaining <= 0 || reducedMotion.matches) {
        endTraceReveal?.();
        return;
      }
      edges.style("underlay-opacity", 0.5 * remaining);
      frame = requestAnimationFrame(paint);
    };
    paint(start);
  }

  const focusStatus = el("p", { class: "map-feedback", "data-testid": "focus-status", role: "status" });
  const selectedLabel = el("span", { class: "map-selected-label" });
  const focusTools = el(
    "div",
    { class: "map-tools map-selection-actions", role: "group", "aria-label": "Focus map" },
    selectedLabel,
  );
  const exploreTools = el("div", { class: "map-command-list" });
  const exploreTitle = el("summary", {}, "Explore");
  const explore = el("details", { class: "map-explore-panel" }, exploreTitle, exploreTools);
  const focusButtons: { button: HTMLButtonElement; kind: FocusRequest["kind"] }[] = [];
  for (const [label, kind] of [
    ["Depends on", "depends-on"],
    ["Used by", "used-by"],
    ["Network connections", "network-connections"],
  ] as const) {
    const control = button(label, () => {
      const selected = selectedNode === null ? undefined : graph.nodes.find((n) => n.data.id === selectedNode);
      const subject =
        kind === "network-connections"
          ? selected?.data.entity === "network"
            ? selected.data.id
            : selected?.data.parent
          : selected?.data.entity === "service"
            ? selected.data.id
            : undefined;
      if (!subject) {
        focusStatus.textContent =
          kind === "network-connections" ? "Select a network or service first." : "Select a service first.";
        return;
      }
      if (!focusReturn) focusReturn = captureView();
      explore.open = false;
      focusNotice = "";
      focus = { kind, subject, depth: 1 };
      chainRoot = null;
      applyView();
      fitMap();
      revealTrace();
    });
    focusButtons.push({ button: control, kind });
    (kind === "network-connections" ? exploreTools : focusTools).append(control);
  }
  const highlight = button("Highlight chain", () => {
    if (selectedNode === null) return;
    chainRoot = selectedNode;
    applyView();
  });
  const clearHighlight = button("Clear highlight", () => {
    chainRoot = null;
    applyView();
  });
  exploreTools.append(highlight, clearHighlight);
  addLocalClose(explore, exploreTools, "Close exploration actions");
  focusTools.append(explore);
  const expandFocus = button("Expand focus", () => {
    if (focus && focus.kind !== "network-connections") {
      focus = { ...focus, depth: focus.depth + 1 };
      applyView();
      fitMap();
      revealTrace();
      if (expandFocus.disabled) fitFocus.focus({ preventScroll: true });
    }
  });
  const fitFocus = button("Fit focus", () => {
    fitMap();
  });
  const focusActions = el(
    "div",
    { class: "map-tools map-focus-actions", role: "group", "aria-label": "Current focus" },
    expandFocus,
    fitFocus,
    button("Back from focus", () => {
      const prior = focusReturn;
      focusReturn = null;
      if (prior) {
        restoreView({ ...prior, selectedNode }, false);
        (
          focusButtons.find((item) => !item.button.hidden && item.kind !== "network-connections")?.button ??
          exploreTitle
        ).focus({ preventScroll: true });
      }
    }),
  );
  toolbar.append(focusTools, focusActions, focusStatus);
  type PlacementJob = {
    history: History;
    readonly origin: { readonly sessionId: number; readonly revision: number };
    positions: readonly NodePosition[];
    readonly waiters: { resolve(): void; reject(reason: unknown): void }[];
  };
  const pendingJobs: PlacementJob[] = [];
  let exporting = false;
  // Feedback belongs to its session. An already frozen image still completes
  // with its original frame and name after a dataset replacement.
  let exportEpoch = 0;
  const strength: Record<History, number> = { none: 0, merge: 1, own: 2 };

  /**
   * Save every node's position once the current work is done. Deferred so the write (and the
   * change events it fires) never runs inside a repository listener or a half-finished sync.
   */
  function persist(history: History): void {
    // Scenario views arrange nodes for this session only: their positions are never saved.
    if (view.kind !== "as-is") return;
    const source = ctx.captureSource();
    const origin = { sessionId: source.sessionId, revision: source.revision };
    const positions = cy.nodes().map((n) => ({
      entity: n.data("entity") as MapEntity,
      id: n.data("entityId") as number,
      ...n.position(),
    }));
    const last = pendingJobs.at(-1);
    if (last && last.origin.sessionId === origin.sessionId && last.origin.revision === origin.revision) {
      if (strength[history] > strength[last.history]) last.history = history;
      last.positions = positions;
      return;
    }
    const job: PlacementJob = { history, origin, positions, waiters: [] };
    pendingJobs.push(job);
    queueMicrotask(() => {
      pendingJobs.splice(pendingJobs.indexOf(job), 1);
      const waiters = job.waiters.splice(0);
      try {
        ctx.savePositions(job.positions, job.history, job.origin);
        waiters.forEach((waiter) => {
          waiter.resolve();
        });
      } catch (error) {
        waiters.forEach((waiter) => {
          waiter.reject(error);
        });
        if (waiters.length === 0) throw error;
      }
    });
  }

  function settlePendingPlacement(): Promise<void> {
    const job = pendingJobs.at(-1);
    if (!job) return Promise.resolve();
    return new Promise((resolve, reject) => {
      job.waiters.push({ resolve, reject });
    });
  }

  /** What Find offers for a node: services carry their network, since names repeat across networks. */
  function findName(node: GraphNode): string {
    const label = node.data.label.split("\n")[0] ?? "";
    if (node.data.entity !== "service" || node.data.parent === undefined) return label;
    const network = graph.nodes.find((n) => n.data.id === node.data.parent);
    return `${label} (${network?.data.label.split("\n")[0] ?? ""})`;
  }

  /** Open the source object described by the graph, regardless of its numeric adapter ID. */
  function openNode(node: GraphNode): void {
    if (view.kind !== "as-is" && snapshot !== null) {
      ctx.inspectNode(node, view, snapshot, comparison);
      return;
    }
    const origin = node.data.origin;
    if (origin.kind === "planned") ctx.openScenario(origin.scenarioId);
    else ctx.open(origin.entity, origin.entityId);
  }

  /**
   * Bring a node into view by name, highlight its chain and open it in the editor. A node hidden by
   * a filter clears the filters first, since finding it is the point.
   */
  async function find(name: string): Promise<boolean> {
    const wanted = name.trim().toLowerCase();
    const candidates = graph.nodes.filter((n) => findName(n).toLowerCase() === wanted);
    if (candidates.length !== 1) {
      return false;
    }
    const node = candidates[0];
    if (!node) return false;
    return navigateFound(node);
  }

  async function navigateFound(requested: GraphNode, revealFiltered = true): Promise<boolean> {
    return await guardedMapChange((request, session) => {
      const node = resolveOrigin(requested.data.origin);
      if (!node) {
        ctx.navigationAborted?.();
        return false;
      }
      const target = cy.getElementById(node.data.id);
      if (revealFiltered && focus === null && target.hasClass("filtered")) {
        for (const select of scopeSelects) select.value = "";
        filter = {};
      }
      selectedNode = node.data.id;
      applyView();
      if (revealFiltered && focus === null) {
        if (cy.zoom() < 0.8) cy.zoom(0.8);
        cy.center(target);
      }
      pendingVisibleNode = node.data.id;
      openNode(node);
      // Opening the inspector changes the canvas width. Read its accepted size before
      // keeping this node visible; node positions and zoom belong to the existing view.
      requestAnimationFrame(() => {
        if (request !== navigationIntent || session !== ctx.captureSource().sessionId) return;
        cy.resize();
        keepAcceptedNodeVisible();
      });
      findResults.replaceChildren();
      findBox.value = "";
      return true;
    });
  }

  function findRecords(query?: string): FindRecord[] {
    const networks = new Map(snapshot?.networks.map((network) => [network.id, network]));
    const projected = view.kind !== "as-is";
    const choices: FindRecord[] = graph.nodes.flatMap((node) => {
      const label = findName(node);
      const network = node.data.entity === "network" ? networks.get(node.data.entityId) : undefined;
      const marking = network?.diagramMarking;
      const searchText = network && [networkMarkingLabel(network), marking?.shortLabel].join(" ").trim();
      if (query && ![label, searchText].join(" ").toLowerCase().includes(query)) return [];
      return [
        {
          value: `map:${node.data.id}`,
          label,
          detail: `${node.data.entity}${projected ? " · projected" : ""}${marking ? ` · ${marking.fullLabel}` : ""}`,
          ...(searchText ? { searchText } : {}),
          inspect: () => navigateFound(node),
        },
      ];
    });
    const baseline = ctx.snapshot();
    const records = (query ? searchEntities(baseline, query) : inventoryRecords(baseline)).filter(
      (match) => view.kind !== "as-is" || !["network", "service", "cds"].includes(match.target.type),
    );
    for (const match of records)
      choices.push({
        value: `record:${match.target.type}:${String(match.target.id)}`,
        label: match.label,
        detail: `${match.target.type}${projected ? " · As-Is" : ""}${match.searchText ? ` · ${match.detail}` : ""}`,
        ...(match.searchText ? { searchText: match.searchText } : {}),
        inspect: () =>
          guardedMapChange(() => {
            if (["network", "service", "cds"].includes(match.target.type)) showAsIs();
            ctx.open(match.target.type, match.target.id);
            findResults.replaceChildren();
            findBox.value = "";
          }),
      });
    return choices;
  }

  function renderFindResults(): void {
    const query = findBox.value.trim().toLowerCase();
    if (!query) {
      findResults.replaceChildren();
      return;
    }
    const choices = findRecords(query);
    const pages = Math.max(1, Math.ceil(choices.length / 30));
    findPage = Math.max(0, Math.min(findPage, pages - 1));
    const rows = choices.slice(findPage * 30, (findPage + 1) * 30).map((item) =>
      button(`${item.label} · ${item.detail ?? ""}`, () => {
        void item.inspect();
      }),
    );
    const previous = button("Previous search results", () => {
      findPage--;
      renderFindResults();
      findResults.querySelector<HTMLButtonElement>("li button")?.focus();
    });
    const next = button("Next search results", () => {
      findPage++;
      renderFindResults();
      findResults.querySelector<HTMLButtonElement>("li button")?.focus();
    });
    previous.disabled = findPage === 0;
    next.disabled = findPage + 1 >= pages;
    findResults.replaceChildren(
      el(
        "p",
        { role: "status", class: "find-count" },
        choices.length === 0
          ? "No matching records. Search names across record types."
          : `${String(findPage * 30 + 1)}–${String(findPage * 30 + rows.length)} of ${String(choices.length)} matching records`,
      ),
      el("ul", { class: "find-result-list" }, ...rows.map((control) => el("li", {}, control))),
      ...(pages > 1 ? [el("nav", { "aria-label": "Search result pages" }, previous, next)] : []),
    );
  }

  /** The id selected in a filter list, or undefined for "All". */
  const chosen = (select: HTMLSelectElement): number | undefined =>
    select.value === "" ? undefined : Number(select.value);

  function readFilter(): MapFilter {
    const networkId = chosen(filterNetwork);
    const categoryId = chosen(filterCategory);
    const orgId = chosen(filterOrg);
    const markingKey = filterMarking.value;
    return {
      ...(networkId === undefined ? {} : { networkId }),
      ...(categoryId === undefined ? {} : { categoryId }),
      ...(orgId === undefined ? {} : { orgId }),
      ...(markingKey ? { markingKey } : {}),
    };
  }

  function selectedOrigin(): GraphOrigin | null {
    return graph.nodes.find((node) => node.data.id === selectedNode)?.data.origin ?? null;
  }

  async function guardedMapChange(
    change: (() => void) | ((request: number, session: number) => boolean),
  ): Promise<boolean> {
    const request = ++navigationIntent;
    const session = ctx.captureSource().sessionId;
    // The workspace guard owns draft decisions. Its request starts immediately, so
    // even an earlier held modal cannot commit a choice for a superseded destination.
    if (ctx.resolveNavigation && !(await ctx.resolveNavigation())) return false;
    if (request !== navigationIntent || ctx.captureSource().sessionId !== session) return false;
    return change(request, session) !== false;
  }

  function showFilterChoices(next: MapFilter, foundational: boolean): void {
    filterNetwork.value = next.networkId === undefined ? "" : String(next.networkId);
    filterMarking.value = next.markingKey ?? "";
    filterCategory.value = next.categoryId === undefined ? "" : String(next.categoryId);
    filterOrg.value = next.orgId === undefined ? "" : String(next.orgId);
    foundationalBox.checked = foundational;
  }

  async function changeScope(next: MapFilter, foundational: boolean): Promise<void> {
    showFilterChoices(filter, showFoundational);
    await guardedMapChange(() => {
      const origin = selectedOrigin();
      showFilterChoices(next, foundational);
      const resolved = readFilter();
      if (
        resolved.networkId !== next.networkId ||
        resolved.categoryId !== next.categoryId ||
        resolved.orgId !== next.orgId ||
        resolved.markingKey !== next.markingKey
      ) {
        showFilterChoices(filter, showFoundational);
        ctx.navigationAborted?.();
        focusStatus.textContent = "The requested filter is no longer available.";
        return;
      }
      filter = resolved;
      showFoundational = foundational;
      applyView();
      ctx.scopeChanged?.(origin);
      if (document.activeElement === clearFilters || document.activeElement === document.body) filtersTitle.focus();
    });
  }

  /** Rebuild a filter list, keeping its choice unless that item is gone (then it falls back to All). */
  function fillFilter(select: HTMLSelectElement, all: string, items: readonly { id: number; name: string }[]): void {
    const keep = items.some((i) => String(i.id) === select.value) ? select.value : "";
    select.replaceChildren(
      option("", all, keep === ""),
      ...items.map((i) => option(String(i.id), i.name, String(i.id) === keep)),
    );
    select.value = keep;
  }

  /**
   * Re-apply everything the view adds on top of the data: hidden foundational links (Q-021), the
   * highlighted chain (always showing its foundational links) and filters. Never moves dataset nodes or writes.
   */
  function applyView(): void {
    endTraceReveal?.();
    if (focus) {
      const expected = focus.kind === "network-connections" ? "network" : "service";
      if (!graph.nodes.some((node) => node.data.id === focus?.subject && node.data.entity === expected)) {
        const prior = focusReturn;
        focus = null;
        focusReturn = null;
        pendingVisibleNode = null;
        focusNotice = `Focus ended when its ${expected} became unavailable in the displayed view. Showing the current map scope.`;
        // The focused viewport may contain only the removed subject. Restore its unfocused framing,
        // retaining the current projection and compatible inventory filters rather than a blank view.
        if (prior) {
          cy.zoom(prior.zoom);
          cy.pan(prior.pan);
        }
      }
    }
    if (chainRoot !== null && cy.getElementById(chainRoot).empty()) chainRoot = null;
    if (selectedNode !== null && cy.getElementById(selectedNode).empty()) selectedNode = null;
    const selected = selectedNode === null ? undefined : graph.nodes.find((node) => node.data.id === selectedNode);
    selectedLabel.textContent = selected ? `Selected: ${findName(selected)}` : "";
    for (const control of focusButtons) {
      control.button.hidden =
        control.kind === "network-connections"
          ? selected?.data.entity !== "service" && selected?.data.entity !== "network"
          : selected?.data.entity !== "service";
    }
    highlight.hidden = selected === undefined;
    clearHighlight.hidden = chainRoot === null;
    focusTools.hidden = selected === undefined && chainRoot === null;
    focusActions.hidden = focus === null;
    const activeFilters = scopeSelects.filter((select) => select.value !== "").length + (showFoundational ? 1 : 0);
    filtersTitle.textContent = activeFilters === 0 ? "Filters" : `Filters (${String(activeFilters)})`;
    const chain: Chain | null = chainRoot === null ? null : traceChain(graph, chainRoot);
    const membership = focus ? focusGraph(graph, focus) : null;
    // Boundary focus already includes every recorded crossing; depth has no meaning there.
    // Directed focus can expand only when another hop adds a logical dependency, including
    // the closing edge of a cycle even if its endpoints are already visible.
    const nextMembership =
      focus && focus.kind !== "network-connections" ? focusGraph(graph, { ...focus, depth: focus.depth + 1 }) : null;
    const canExpand =
      membership !== null && nextMembership !== null && nextMembership.dependencies.size > membership.dependencies.size;
    expandFocus.hidden = focus?.kind === "network-connections";
    expandFocus.disabled = !canExpand;
    if (selected && membership && !membership.visible.has(selected.data.id)) {
      selectedLabel.textContent = `Selected: ${findName(selected)} (outside current focus)`;
    }
    const filtered = membership
      ? new Set(
          [...graph.nodes, ...graph.edges]
            .filter((item) => !membership.visible.has(item.data.id))
            .map((item) => item.data.id),
        )
      : snapshot === null
        ? new Set<string>()
        : filterGraph(snapshot, graph, filter);
    const terms = dependencyTerms[view.kind];
    readingCaveat.textContent = `${terms.legend}; connectivity is not verified. Crossing another network box does not imply transit.`;
    focusStatus.textContent = membership
      ? `${membership.label}. ${focus?.kind !== "network-connections" && !canExpand ? `No further ${terms.count} to show in this direction. ` : ""}Strict inventory filters are suspended during focus; Back restores them.`
      : focusNotice;
    cy.batch(() => {
      cy.elements().forEach((e) => {
        const id = e.id();
        const inChain = chain !== null && (chain.nodes.has(id) || chain.edges.has(id));
        e.toggleClass("hidden", e.hasClass("to-foundational") && !showFoundational && membership === null);
        e.toggleClass("remote-endpoint", membership?.remote.has(id) ?? false);
        e.toggleClass("chain", inChain);
        e.toggleClass("chain-root", id === selectedNode);
        e.toggleClass("dimmed", chain !== null && !inChain);
        e.toggleClass("filtered", filtered.has(id));
        const status = comparison && e.isNode() ? comparison.status.get(e.data("entityId") as number) : undefined;
        const service = e.data("entity") === "service";
        e.toggleClass("added", service && status === "added");
        e.toggleClass("merge-target", service && status === "merge-target");
        e.toggleClass("rehomed", service && status === "rehomed");
        e.toggleClass("retired", service && status === "retired");
        e.toggleClass("merged", service && status === "merged");
        e.toggleClass(
          "removed",
          comparison !== null && e.isEdge() && comparison.removedDependencies.has(e.data("dependency") as string),
        );
      });
    });
    const scopedServices = new Map<string, number>();
    for (const node of graph.nodes) {
      const region = node.data.parent;
      if (region && !filtered.has(node.data.id)) scopedServices.set(region, (scopedServices.get(region) ?? 0) + 1);
    }
    const regions: HTMLElement[] = [];
    detailedRegionHeadings = canvas.clientWidth >= 680;
    for (const region of snapshot?.networks ?? []) {
      const id = nodeId("network", region.id);
      if (filtered.has(id)) continue;
      const count = scopedServices.get(id) ?? 0;
      const kind = region.kind === "external" ? "External" : "Internal";
      const unit = view.kind === "compare" ? "representation" : "service";
      const countLabel = `${String(count)} ${unit}${count === 1 ? "" : "s"} in scope`;
      const shortMarking = region.diagramMarking?.shortLabel ?? region.marking;
      const heading = `${region.name}\n${kind} · ${String(count)} shown\n${shortMarking}`;
      // Keep compact viewport headings close to their own region; the complete regional roster
      // remains available through Reading the map at every viewport size.
      const cyNode = cy.getElementById(id);
      const compactHeading = `${region.name}\n${shortMarking}`;
      cyNode.data({
        heading,
        compactHeading,
        label: detailedRegionHeadings && !chainRoot && !focus ? heading : compactHeading,
      });
      regions.push(el("li", {}, `${region.name} · ${kind} · ${countLabel} · ${networkMarkingLabel(region)}`));
    }
    regionList.replaceChildren(...regions);
    applyZoom();
    // Cytoscape 3.34 keeps a per-element visibility cache that a class toggle does not clear; the
    // renderer reads it, so recompute styles (cheap at this size).
    cy.style().update();
    const limitedRouteOffsets = applyRouteOffsets();
    unresolvedKey.hidden = cy.edges(".unresolved:visible").empty();
    const links = new Set(graph.edges.filter((e) => e.data.foundational).map((e) => e.data.dependency)).size;
    foundationalLabel.textContent = `Show foundational links (${String(links)})`;
    const root = chainRoot === null ? undefined : graph.nodes.find((n) => n.data.id === chainRoot);
    const hiddenDependencies = new Set(
      cy
        .edges()
        .filter((edge) => !edge.visible())
        .map((edge) => edge.data("dependency") as string),
    );
    const visibleDependencies = new Set(
      cy
        .edges()
        .filter((edge) => edge.visible())
        .map((edge) => edge.data("dependency") as string),
    );
    const hiddenFoundational = new Set(
      graph.edges
        .filter(
          (edge) =>
            edge.data.foundational &&
            hiddenDependencies.has(edge.data.dependency) &&
            !visibleDependencies.has(edge.data.dependency),
        )
        .map((edge) => edge.data.dependency),
    ).size;
    summary.textContent = summarize(graph, {
      hiddenFoundationalCount: hiddenFoundational,
      ...(chain && root ? { chain: { label: root.data.label.split("\n")[0] ?? "", ...chain } } : {}),
      ...(filtered.size > 0 ? { filtered } : {}),
    });
    const total = new Set(graph.edges.map((edge) => edge.data.dependency)).size;
    const namedFilters = (
      [
        ["Network", filterNetwork],
        ["Network marking", filterMarking],
        ["Category", filterCategory],
        ["Organization", filterOrg],
      ] as const
    ).flatMap(([label, select]) =>
      select.value
        ? [
            `${label}${focus ? " filter suspended during focus" : ""}: ${select.selectedOptions[0]?.textContent ?? select.value}`,
          ]
        : [],
    );
    const focusLabels = membership ? [membership.label] : [];
    scopeNotes = [
      ...(hiddenFoundational
        ? [
            `${String(hiddenFoundational)} foundational ${hiddenFoundational === 1 ? "dependency" : "dependencies"} hidden`,
          ]
        : []),
      ...focusLabels,
      ...namedFilters,
    ];
    const qualifiers = [
      `${String(hiddenFoundational)} foundational ${hiddenFoundational === 1 ? "dependency" : "dependencies"} hidden · ` +
        `${String(visibleDependencies.size)} of ${String(total)} ${terms.count} in scope`,
      ...focusLabels,
      ...(focusNotice ? [focusNotice] : []),
      ...(limitedRouteOffsets
        ? ["Route overlap reduction is limited in this dense view. Narrow the scope for more detail."]
        : []),
      ...(chainRoot !== null
        ? ["Selected-chain captions are prioritized; captures include other context captions where space permits."]
        : []),
      ...(visibleDependencies.size === 0
        ? [total === 0 ? terms.empty : "No dependency links are visible in this scope."]
        : []),
      ...namedFilters,
    ];
    scopeEntries = qualifiers;
    scope.textContent = qualifiers.join(" · ");
    const networkCount = cy.nodes(".network:visible").length;
    const serviceCount = cy.nodes(".service:visible").length;
    const inventoryCount = snapshot?.services.length ?? 0;
    counts.textContent =
      `${String(networkCount)} ${networkCount === 1 ? "network" : "networks"} · ` +
      (view.kind === "compare" && comparison
        ? `${String(serviceCount)} service representations in scope · ${String(comparison.services.asIs)} recorded / ${String(comparison.services.toBe)} proposed`
        : `${String(serviceCount)} of ${String(inventoryCount)} ${inventoryCount === 1 ? "service" : "services"} in scope`);
    stageTitle.textContent =
      view.kind === "compare"
        ? "Scenario comparison"
        : view.kind === "to-be"
          ? "Proposed landscape"
          : "Network landscape";
    const hasNetworks = graph.nodes.some((node) => node.data.entity === "network");
    const nodesVisible = hasVisibleNodes();
    const hasFilters = Object.values(filter).some((value) => value !== undefined);
    empty.hidden = hasNetworks && nodesVisible;
    updateZoomControls();
    emptyMessage.textContent = !hasNetworks
      ? "Add a network to start the map."
      : "No records match the current map filters. ";
    clearFilters.hidden = !hasNetworks || nodesVisible || !hasFilters;
    empty.replaceChildren(emptyMessage, ...(clearFilters.hidden ? [] : [clearFilters]));
    updateExportButtons();
  }

  /** Route decoration changes display geometry only, never the snapshot or repository. */
  function applyRouteOffsets(): boolean {
    cy.edges().removeStyle("curve-style control-point-distances control-point-weights edge-distances");
    const edges = cy.edges().filter((edge) => edge.visible());
    const leaves = cy.nodes().filter((node) => !node.isParent() && node.visible());
    const networks = cy.nodes(".network").filter((node) => node.visible());
    if (edges.length * (leaves.length + networks.length) > ROUTE_OFFSET_BUDGET) return true;
    const obstacles = leaves.map((node) => ({
      id: node.id(),
      box: node.boundingBox({ includeLabels: true, includeOverlays: false }),
    }));
    // Compound containers are intentionally crossed. Their title and marking text remain obstacles.
    const headings = networks.map((node) => {
      const box = node.boundingBox({
        includeNodes: false,
        includeEdges: false,
        includeLabels: true,
        includeOverlays: false,
      });
      return { x1: box.x1 - 6, y1: box.y1 - 6, x2: box.x2 + 6, y2: box.y2 + 6 };
    });
    const routes = edges
      .edges()
      .map((edge) => {
        const source = edge.source();
        const target = edge.target();
        const from = source.id();
        const to = target.id();
        const boxes = obstacles.filter(({ id }) => id !== from && id !== to).map(({ box }) => box);
        return { id: edge.id(), start: source.position(), end: target.position(), obstacles: [...boxes, ...headings] };
      })
      .filter(({ start, end }) => start.x !== end.x || start.y !== end.y);
    const { offsets, limited } = planRouteOffsets(routes);
    edges.forEach((edge) => {
      const distance = offsets.get(edge.id());
      if (distance === undefined) return;
      if (distance !== 0) {
        edge.style({
          "curve-style": "unbundled-bezier",
          "edge-distances": "node-position",
          "control-point-distances": String(distance),
          "control-point-weights": "0.5",
        });
      } else if (!limited) edge.style("curve-style", "straight");
    });
    return limited;
  }

  function hasVisibleNodes(): boolean {
    return cy
      .nodes()
      .filter((node) => node.visible())
      .nonempty();
  }

  function updateExportButtons(): void {
    const disabled = exporting || !hasVisibleNodes();
    exportPng.disabled = disabled;
    exportSvg.disabled = disabled;
  }

  function captureContent(name: string, unsaved: boolean, revision: number): FrameContent {
    const viewName = viewSelect.selectedOptions[0]?.textContent ?? "As-Is";
    const details = [
      counts.textContent,
      ...scopeEntries,
      "Current viewport: records outside the pan/zoom view are not captured",
      ...(chainRoot === null
        ? []
        : [
            `Selected chain: ${graph.nodes.find((node) => node.data.id === chainRoot)?.data.label.split("\n")[0] ?? ""}`,
          ]),
      ...(unsaved ? ["Includes changes not saved to file"] : []),
      `Applied revision ${String(revision)}`,
    ];
    const extent = cy.extent();
    const visible = cy.elements().filter((element) => {
      if (!element.visible()) return false;
      const box = element.boundingBox({});
      return box.x1 < extent.x2 && box.x2 > extent.x1 && box.y1 < extent.y2 && box.y2 > extent.y1;
    });
    const edges = visible.edges();
    const nodes = visible.nodes();
    const keys: MapKey[] = [];
    if (nodes.filter(".service").nonempty()) keys.push("service");
    if (nodes.filter(".cds").nonempty()) keys.push("cds");
    if (edges.nonempty()) keys.push("local");
    for (const kind of ["via-cds", "cross-domain", "unresolved", "external"] as const)
      if (edges.filter(`.${kind}`).nonempty()) keys.push(kind);
    const selected = graph.nodes.find((node) => node.data.id === selectedNode);
    const subject = selected
      ? `${selected.data.entity === "cds" ? "CDS" : selected.data.entity === "service" ? "Service" : "Network"} · ${findName(selected)}`
      : undefined;
    if (focus && selected?.data.entity === "service") {
      const routes = new Set(edges.map((edge) => edge.data("dependency") as string));
      if (routes.size <= 3) {
        for (const dependency of snapshot?.dependencies ?? []) {
          if (!routes.has(`${String(dependency.consumerServiceId)}-${String(dependency.providerServiceId)}`)) continue;
          const consumer = graph.nodes.find((n) => n.data.id === nodeId("service", dependency.consumerServiceId));
          const provider = graph.nodes.find((n) => n.data.id === nodeId("service", dependency.providerServiceId));
          if (!consumer || !provider) continue;
          const gateway = snapshot?.cds.find((c) => c.id === dependency.viaCdsId);
          details.push(`${findName(consumer)} → ${findName(provider)}${gateway ? " via " + gateway.name : ""}`);
        }
      }
    }
    if (view.kind === "compare" && selected?.data.entity === "service") {
      const all = (snapshot?.scenarioChanges ?? []).filter(
        (change) => view.kind === "compare" && change.scenarioId === view.scenarioId,
      );
      const origin = selected.data.origin;
      const relatedChanges = new Set<number>();
      for (const edge of edges) {
        if (edge.data("consumer") === selected.data.id || edge.data("provider") === selected.data.id) {
          const key = edge.data("dependency") as string;
          for (const changeId of comparison?.overlay.projection.dependencyProvenance.get(key)?.responsibleChangeIds ??
            []) {
            relatedChanges.add(changeId);
          }
        }
      }
      for (const change of all) {
        const affects =
          origin.kind === "planned"
            ? (change.kind === "add" && change.id === origin.changeId) ||
              (change.kind === "merge" && change.intoChangeId === origin.changeId)
            : (change.kind !== "add" && change.serviceId === origin.entityId) ||
              (change.kind === "merge" && change.intoServiceId === origin.entityId);
        if (affects || relatedChanges.has(change.id)) details.push(ctx.describeProposal(change, all));
      }
    }
    const legend = [
      `${dependencyTerms[view.kind].legend}; connectivity is not verified`,
      "Crossing another network box does not imply transit",
      ...(nodes.filter(".foundational").nonempty() ? ["Foundational service"] : []),
      ...(nodes.filter(".added").nonempty() ? ["Added service"] : []),
      ...(nodes.filter(".merge-target").nonempty() ? ["Merge target"] : []),
      ...(nodes.filter(".rehomed").nonempty() ? ["Re-homed service"] : []),
      ...(nodes.filter(".retired, .merged").nonempty() ? ["Retired or merged away"] : []),
      ...(edges.filter(".removed").nonempty() ? ["Removed dependency"] : []),
    ];
    if (focus) legend.push("Remote endpoint: service outside the focused network");
    const markingsInFrame = (snapshot?.networks ?? []).filter(
      (network) => network.diagramMarking && nodes.getElementById(nodeId("network", network.id)).nonempty(),
    );
    if (markingsInFrame.length > 0) {
      legend.push(NETWORK_LABEL_NOTE);
      // Bound the caption so the map remains visible on small captures.
      for (const network of markingsInFrame.slice(0, 3)) {
        const marking = network.diagramMarking;
        if (marking && marking.shortLabel !== marking.fullLabel)
          legend.push(`${network.name} · ${marking.shortLabel} = ${marking.fullLabel}`);
      }
      if (markingsInFrame.length > 3)
        legend.push("See network inspection or an assessment report for additional label details.");
    }
    return { title: `${name} / ${viewName}`, ...(subject ? { subject } : {}), details, legend, keys };
  }

  function beginExport(format: "PNG" | "SVG"): boolean {
    if (exporting || snapshot === null || !hasVisibleNodes()) return false;
    exporting = true;
    exportStatus.textContent = `Exporting ${format}…`;
    element.setAttribute("aria-busy", "true");
    updateExportButtons();
    return true;
  }

  // Keep this synchronous: source metadata and the renderer must freeze the same view.
  function prepareExport() {
    endTraceReveal?.();
    const source = ctx.captureSource();
    const capturedName =
      view.kind === "as-is" ? source.name : `${source.name} ${viewSelect.selectedOptions[0]?.textContent ?? ""}`;
    const { marking, caveat } = ctx.snapshot();
    const context = document.createElement("canvas").getContext("2d");
    if (!context) throw new Error("no 2D canvas");
    const measure = (text: string, font: string) => {
      context.font = font;
      return context.measureText(text).width;
    };
    const frame = layoutFrame(
      cy.width() * 2,
      { ...captureContent(source.name, source.unsaved, source.revision), banner: bannerText(marking, caveat) },
      (text, size, bold) => measure(text, `${bold ? "bold " : ""}${String(size)}px "Segoe UI", system-ui, sans-serif`),
      cy.height() * 2,
    );
    return { capturedName, marking, caveat, frame, measure };
  }

  // A keyboard capture can start with the pointer still over a service. Keep
  // transient hover captions out of both renderers and restore the live view.
  function renderCapture<T>(frame: FrameLayout, draw: () => T): T {
    const hovered = cy.nodes(".hover");
    hovered.removeClass("hover");
    try {
      const fit = Math.min(
        1280 / (frame.width ?? cy.width() * 2),
        720 / (cy.height() * 2 + frame.topHeight + frame.bottomHeight + 2 * (frame.bandHeight ?? 0)),
      );
      // Bounded dependency and named-change briefs keep endpoint text readable
      // after the entire framed image is fitted to the presentation area.
      const bounded =
        (focus !== null && focus.kind !== "network-connections") || (view.kind === "compare" && selectedNode !== null);
      applyZoom(true, bounded ? Math.max(2, 1.02 / fit) : 2);
      return draw();
    } finally {
      hovered.addClass("hover");
      applyZoom();
    }
  }

  function finishExport(format: "PNG" | "SVG", epoch: number): void {
    if (epoch !== exportEpoch) return;
    exporting = false;
    element.setAttribute("aria-busy", "false");
    if (exportStatus.textContent === `Exporting ${format}…`) exportStatus.textContent = `${format} export cancelled.`;
    updateExportButtons();
  }

  /** Freeze the source and pixel render before awaiting browser image decoding or encoding. */
  async function exportView(): Promise<void> {
    if (!beginExport("PNG")) return;
    const epoch = exportEpoch;
    try {
      if ((await ctx.resolveCapture()) === "cancel") return;
      if (epoch !== exportEpoch) return;
      if (!hasVisibleNodes()) return;
      const { capturedName, marking, caveat, frame } = prepareExport();
      const map = await renderCapture(frame, () =>
        cy.png({ output: "blob-promise", bg: MAP_BACKGROUND, full: false, scale: 2 }),
      );
      const image = await frameWithBanner(map, marking, caveat, frame);
      ctx.saveImage(image, "png", capturedName);
      if (epoch === exportEpoch) exportStatus.textContent = "PNG download started.";
    } catch {
      if (epoch === exportEpoch) exportStatus.textContent = "Could not export PNG. Try again.";
    } finally {
      finishExport("PNG", epoch);
    }
  }

  /** Freeze SVG scene and frame from the same current viewport without changing saved positions. */
  async function exportVector(): Promise<void> {
    if (!beginExport("SVG")) return;
    const epoch = exportEpoch;
    try {
      if ((await ctx.resolveCapture()) === "cancel") return;
      if (epoch !== exportEpoch) return;
      if (!hasVisibleNodes()) return;
      const { capturedName, marking, caveat, frame, measure } = prepareExport();
      const scene = renderCapture(frame, () => sceneFromMap(cy, 2, measure));
      const image = new Blob([svgDocument(scene, marking, caveat, frame)], { type: "image/svg+xml" });
      ctx.saveImage(image, "svg", capturedName);
      if (epoch === exportEpoch) exportStatus.textContent = "SVG download started.";
    } catch {
      if (epoch === exportEpoch) exportStatus.textContent = "Could not export SVG. Try again.";
    } finally {
      finishExport("SVG", epoch);
    }
  }

  /** Reveal labels for layout/capture; capture retains structural text at its actual render scale. */

  function applyZoom(exporting = false, labelScale = 1): void {
    // Layout preparation retains its existing geometry. A real 2x capture also
    // scales the minimum label pixels, preserving the UI's font rather than halving it.
    const zoom = cy.zoom() * (exporting ? 2 : 1);
    // A model-space growth cap becomes unreadable on wide maps. Preserve the
    // screen-space minimum at every zoom; stored node positions stay unchanged.
    const grow = (base: number, min: number) => Math.max(base, min / zoom);
    const networkFont = grow(20, MIN_NETWORK_LABEL_PX * labelScale);
    const cdsFont = grow(16, MIN_CDS_LABEL_PX * labelScale);
    const display = !exporting || labelScale >= 2;
    const detail = focus !== null || chainRoot !== null;
    const captureDetail = exporting && display && detail;
    const serviceFont = display && detail ? grow(16, MIN_SERVICE_LABEL_PX * labelScale) : 16;
    cy.batch(() => {
      // Overview captures keep the current view's service-label priority.
      // An explicitly detailed question also admits context captions where they
      // fit; layout preparation reveals every caption for spacing calculations.
      cy.nodes(".service").toggleClass(
        "quiet",
        display && focus === null && !captureDetail && 16 * cy.zoom() < MIN_SERVICE_LABEL_PX,
      );
      // A focused question must retain its few endpoint identities, including
      // those outside the selected network, at a readable screen size.
      cy.nodes(".service").style({
        "font-size": serviceFont,
        "text-max-width": display ? (92 * serviceFont) / 16 : 140,
      });
      if (display) {
        const selectedFont = grow(16, 14 * labelScale);
        cy.nodes(".service.chain-root").style({
          "font-size": selectedFont,
          "text-max-width": (92 * selectedFont) / 16,
        });
      }
      cy.nodes(".network").style({
        "font-size": networkFont,
        "text-max-width": display ? (400 * networkFont) / 20 : 400,
        // A displaced endpoint caption must not resize its parent container and
        // move a heading that was already placed. Nodes still define the box.
        "compound-sizing-wrt-labels": display && detail ? "exclude" : "include",
      });
      cy.nodes(".cds").style({ "font-size": cdsFont, "text-max-width": display ? (280 * cdsFont) / 16 : 280 });
    });
    // Layout measures the original geometry. Real screen/capture headings use
    // the same display-only offsets, so PNG and SVG read the computed label box.
    if (display) separateLabels();
    else
      cy.nodes(".network, .cds, .service").forEach((node) => {
        node.style({ "text-margin-x": 0, "text-margin-y": node.hasClass("network") ? -4 : 4 });
      });
  }

  function hasMarkedOverview(): boolean {
    return (
      focus === null &&
      chainRoot === null &&
      (snapshot?.networks.some(
        (network) => network.diagramMarking && cy.getElementById(nodeId("network", network.id)).visible(),
      ) ??
        false)
    );
  }

  /** Move visible captions, never nodes, a short distance from their natural anchor. */
  function separateLabels(): void {
    cy.nodes(".network, .cds, .service").forEach((node) => {
      node.style({ "text-margin-x": 0, "text-margin-y": node.hasClass("network") ? -4 : 4 });
    });
    const headings = cy
      .nodes(".network, .cds, .service")
      .filter(
        (node) =>
          node.visible() &&
          (!node.hasClass("service") || node.hasClass("chain-root") || focus !== null || chainRoot !== null) &&
          String(node.style("label") as unknown) !== "",
      );
    const occupied: { x1: number; y1: number; x2: number; y2: number }[] = [];
    const zoom = cy.zoom();
    const extent = cy.extent();
    const gap = 4 / zoom;
    // At full extent a caption near the left or right edge has fewer legal
    // positions. Give it a place before headings farther into the map.
    const ordered = headings.map((node) => node as NodeSingular);
    const wholeLandscape = ordered.every((node) => {
      const p = node.position();
      return p.x >= extent.x1 && p.x <= extent.x2 && p.y >= extent.y1 && p.y <= extent.y2;
    });
    const markedOverview = wholeLandscape && hasMarkedOverview();
    const regions =
      wholeLandscape && (cy.width() <= 480 || markedOverview)
        ? cy.nodes(".network:visible").map((node) => ({
            id: node.id(),
            body: node.boundingBox({ includeLabels: false, includeOverlays: false }),
          }))
        : [];
    const edgeRoom = (node: NodeSingular) =>
      wholeLandscape ? Math.min(80, zoom * Math.min(node.position().x - extent.x1, extent.x2 - node.position().x)) : 80;
    // Network headings define the overview; CDS headings yield next, then the
    // focused endpoint captions. Stable IDs
    // break ties, so repeated Fit does not walk labels away from their anchors.
    ordered.sort(
      (a, b) =>
        (b.hasClass("network") ? 3 : b.hasClass("cds") ? 2 : b.hasClass("chain") ? 1 : 0) -
          (a.hasClass("network") ? 3 : a.hasClass("cds") ? 2 : a.hasClass("chain") ? 1 : 0) ||
        edgeRoom(a) - edgeRoom(b) ||
        a.position().y - b.position().y ||
        a.id().localeCompare(b.id()),
    );
    for (const node of ordered) {
      const box = node.boundingBox({
        includeNodes: false,
        includeEdges: false,
        includeLabels: true,
        includeOverlays: false,
      });
      const direction = node.hasClass("network") ? -1 : 1;
      const optional =
        node.hasClass("service") &&
        focus === null &&
        !node.hasClass("chain-root") &&
        !node.hasClass("chain") &&
        !node.hasClass("hover");
      // Optional context stays close enough to its own glyph to remain an
      // annotation, rather than spreading quiet names across the whole map.
      const radius = optional
        ? Math.min(80, 2 * (box.y2 - box.y1) * zoom)
        : node.hasClass("network") || regions.length
          ? 144
          : 96;
      const candidates: { x: number; y: number }[] = [];
      // Crowded phone regions may also carry a title just below their own box.
      // CDS captions stay below their diamonds.
      const placeAroundRegion = node.hasClass("network") && regions.length > 0;
      for (let y = placeAroundRegion ? -radius : 0; y <= radius; y += 8)
        for (let x = -Math.ceil(radius / 8) * 8; x <= radius; x += 8)
          if (x * x + y * y <= radius * radius) candidates.push({ x, y: y * direction });
      if (markedOverview && placeAroundRegion) {
        const own = regions.find(({ id }) => id === node.id());
        if (own) {
          // A dense region can be taller than the caption's search radius.
          // Try the space immediately below that region as a second anchor.
          const below = (own.body.y2 - box.y1) * zoom + 4;
          for (let x = -radius; x <= radius; x += 8) candidates.push({ x, y: below });
        }
      }
      // Prefer keeping a network heading close above its own box rather than
      // floating it into the network in the row above.
      const verticalPenalty = node.hasClass("network") ? 4 : 1;
      candidates.sort(
        (a, b) =>
          a.x * a.x + verticalPenalty * a.y * a.y - b.x * b.x - verticalPenalty * b.y * b.y ||
          Math.abs(a.x) - Math.abs(b.x) ||
          a.x - b.x,
      );
      const at = (offset: { x: number; y: number }) => ({
        x1: box.x1 + offset.x / zoom,
        x2: box.x2 + offset.x / zoom,
        y1: box.y1 + offset.y / zoom,
        y2: box.y2 + offset.y / zoom,
      });
      const anchor = node.position();
      const anchorVisible =
        anchor.x >= extent.x1 && anchor.x <= extent.x2 && anchor.y >= extent.y1 && anchor.y <= extent.y2;
      const available = (candidate: { x: number; y: number }, stayInside: boolean) => {
        const b = at(candidate);
        if (stayInside && (b.x1 < extent.x1 || b.y1 < extent.y1 || b.x2 > extent.x2 || b.y2 > extent.y2)) return false;
        if (
          placeAroundRegion &&
          regions.some(({ id, body }) =>
            id === node.id() && !markedOverview
              ? candidate.y > 0 && b.y1 < body.y2 + 1 / zoom
              : b.x1 < body.x2 && b.x2 > body.x1 && b.y1 < body.y2 && b.y2 > body.y1,
          )
        )
          return false;
        return occupied.every(
          (a) => b.x1 >= a.x2 + gap || b.x2 + gap <= a.x1 || b.y1 >= a.y2 + gap || b.y2 + gap <= a.y1,
        );
      };
      const free =
        candidates.find((candidate) => available(candidate, optional || anchorVisible)) ??
        (!optional && anchorVisible ? candidates.find((candidate) => available(candidate, false)) : undefined);
      // Context names are useful in a detailed capture only while they fit.
      // Never remove a current-question endpoint to make room for dimmed context.
      if (!free && optional) {
        node.addClass("quiet");
        continue;
      }
      const offset = free ?? { x: 0, y: 0 };
      node.style({
        "text-margin-x": offset.x / zoom,
        "text-margin-y": (node.hasClass("network") ? -4 : 4) + offset.y / zoom,
      });
      occupied.push(at(offset));
    }
  }

  /** Lay out with every label in place, so spacing leaves room for labels hidden while zoomed out. */
  function withAllLabels(run: () => void): void {
    // Layout must include every constrained leaf, including nodes temporarily hidden by focus
    // or strict filters. Otherwise fcose cannot bind a hidden leaf's fixed-node constraint.
    cy.elements().removeClass("filtered hidden");
    cy.style().update();
    applyZoom(true);
    try {
      run();
    } finally {
      applyView();
    }
  }

  function fitMap(): void {
    // Focus controls can change the canvas height in this same event. Measure
    // that layout before fitting instead of waiting for ResizeObserver's frame.
    cy.resize();
    const visible = cy.elements().filter((item) => item.visible());
    // Screen-sized captions can be wider than their network on a phone.
    // Fit the network bodies first so a previous caption offset cannot change
    // the scale or center of the next Fit.
    const narrow = cy.width() <= 480;
    const markSpace = hasMarkedOverview();
    // Wide headings have three screen-sized lines. Preserve enough margin for either anchor.
    const padding = markSpace ? Math.min(narrow ? 48 : 64, Math.min(cy.width(), cy.height()) / 3) : FIT_MARGIN;
    const bodyFirst = narrow || markSpace;
    if (bodyFirst) {
      const bodies = visible.nodes().boundingBox({ includeLabels: false, includeOverlays: false });
      // Cytoscape accepts a model-space bounding box here; its bundled type
      // declares only the element collection and selector overloads.
      const camera = cy as Core & { fit(bounds: typeof bodies, padding: number): Core };
      camera.fit(bodies, padding);
    } else cy.fit(visible, FIT_MARGIN);
    // Fitting switches semantic label density. Plan against the boxes the reader
    // actually sees, including the CDS captions, rather than the pre-fit detail view.
    applyZoom();
    applyRouteOffsets();
    if (bodyFirst && visible.edges().nonempty()) {
      const routes = visible.edges().boundingBox({ includeLabels: false, includeOverlays: false });
      const viewport = cy.extent();
      if (routes.x1 < viewport.x1 || routes.x2 > viewport.x2 || routes.y1 < viewport.y1 || routes.y2 > viewport.y2) {
        cy.fit(visible, padding);
        applyZoom();
        applyRouteOffsets();
      }
    }
  }

  function fitWhenSized(): void {
    if (!needsFit || canvas.clientWidth === 0 || canvas.clientHeight === 0) return;
    needsFit = false;
    fitMap();
  }
  function keepAcceptedNodeVisible(): void {
    if (pendingVisibleNode !== selectedNode) pendingVisibleNode = null;
    if (pendingVisibleNode === null || canvas.clientWidth === 0 || canvas.clientHeight === 0) return;
    const node = cy.getElementById(pendingVisibleNode);
    pendingVisibleNode = null;
    if (node.empty() || !node.visible()) return;
    const compact = cy.width() <= 600;
    const box = node.renderedBoundingBox({ includeLabels: compact, includeOverlays: false });
    const region = node.parent();
    if (compact && region.nonempty()) {
      const heading = region.renderedBoundingBox({ includeNodes: false, includeLabels: true, includeOverlays: false });
      const left = Math.min(box.x1, heading.x1);
      const right = Math.max(box.x2, heading.x2);
      const top = Math.min(box.y1, heading.y1);
      const bottom = Math.max(box.y2, heading.y2);
      if (right - left <= cy.width() - 2 * FIT_MARGIN) {
        box.x1 = left;
        box.x2 = right;
      }
      if (bottom - top <= cy.height() - 2 * FIT_MARGIN) {
        box.y1 = top;
        box.y2 = bottom;
      }
    }
    const position = node.renderedPosition();
    const shift = (start: number, end: number, center: number, size: number) => {
      const margin = Math.min(FIT_MARGIN, size / 4);
      if (end - start > size - margin * 2) return Math.max(margin, Math.min(size - margin, center)) - center;
      if (start < margin) return margin - start;
      if (end > size - margin) return size - margin - end;
      return 0;
    };
    const x = shift(box.x1, box.x2, position.x, cy.width());
    const y = shift(box.y1, box.y2, position.y, cy.height());
    if (x !== 0 || y !== 0) {
      const pan = cy.pan();
      cy.pan({ x: pan.x + x, y: pan.y + y });
    }
  }
  let zoomQueued = false;
  cy.on("zoom", () => {
    updateZoomControls();
    if (zoomQueued) return;
    zoomQueued = true;
    requestAnimationFrame(() => {
      zoomQueued = false;
      applyZoom();
    });
  });
  // Hovering a node shows its label even when it is too small to keep on screen.
  cy.on("mouseover", "node", (event) => {
    (event.target as NodeSingular).addClass("hover");
  });
  cy.on("mouseout", "node", (event) => {
    (event.target as NodeSingular).removeClass("hover");
  });
  let lastVisibleDimensions: { width: number; height: number } | null = null;
  new ResizeObserver(() => {
    cy.resize();
    if (canvas.clientWidth > 1 && canvas.clientHeight > 1) {
      lastVisibleDimensions = { width: canvas.clientWidth, height: canvas.clientHeight };
      const wide = canvas.clientWidth >= 680;
      if (wide !== detailedRegionHeadings) {
        detailedRegionHeadings = wide;
        cy.nodes(".network").forEach((region) => {
          region.data("label", region.data(wide && !chainRoot && !focus ? "heading" : "compactHeading") as string);
        });
        applyZoom();
      }
    }
    fitWhenSized();
    keepAcceptedNodeVisible();
  }).observe(canvas);

  // A core-level listener sees each tap once, on the innermost node (compound events bubble).
  cy.on("tap", (event) => {
    const target = event.target as Core | NodeSingular;
    if (target === cy) {
      selectedNode = null;
      applyView();
      return;
    }
    if (!(target as NodeSingular).isNode()) {
      const edge = target as unknown as { data(key: string): string };
      const consumer = Number(edge.data("consumer").replace("service-", ""));
      const provider = Number(edge.data("provider").replace("service-", ""));
      if (snapshot && Number.isSafeInteger(consumer) && Number.isSafeInteger(provider))
        ctx.inspectDependency?.(consumer, provider, snapshot, view.kind !== "as-is");
      return;
    }
    const node = target as NodeSingular;
    const selected = graph.nodes.find((item) => item.data.id === node.id());
    if (selected) void navigateFound(selected, false);
  });
  // Dragging a network drags its services; either way, save the new arrangement.
  cy.on("dragfree", "node", () => {
    applyRouteOffsets();
    persist("own");
  });

  /**
   * Sync elements with the repository. Every leaf with a saved position goes there (so undo and redo
   * move nodes back); returns the added or re-parented leaves that have none and need placing.
   */
  function sync(): NodeCollection {
    const current = viewSnapshot(ctx.snapshot());
    snapshot = current;
    graph = buildGraph(current);
    positions = current.positions;
    fillFilter(filterNetwork, "All networks", current.networks);
    fillFilter(filterCategory, "All categories", current.categories);
    fillFilter(filterOrg, "All organizations", current.organizations);
    const keepMarking = filterMarking.value;
    const markings = new Map(
      current.networks.map((network) => [networkMarkingFilterKey(network), networkMarkingLabel(network)]),
    );
    filterMarking.replaceChildren(
      option("", "All markings"),
      ...[...markings].sort((a, b) => a[1].localeCompare(b[1])).map(([key, label]) => option(key, label)),
    );
    filterMarking.value = markings.has(keepMarking) ? keepMarking : "";
    filter = readFilter();
    findOptions.replaceChildren(
      ...graph.nodes
        .map(findName)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => el("option", { value: name })),
    );
    const wanted = new Map<string, GraphNode | GraphEdge>([...graph.nodes, ...graph.edges].map((e) => [e.data.id, e]));
    let fresh = cy.collection();

    cy.batch(() => {
      cy.remove(cy.elements().filter((e) => !wanted.has(e.id())));

      for (const def of graph.nodes) {
        const existing = cy.getElementById(def.data.id);
        const parent = def.data.parent ?? null;
        if (existing.empty()) {
          const added = cy.add(def);
          const container = parent === null ? null : cy.getElementById(parent);
          // Start a new service at its network so placement keeps it there.
          if (container?.nonempty()) added.position({ ...container.position() });
          fresh = fresh.union(added);
          continue;
        }
        existing.data("label", def.data.label);
        existing.data("origin", def.data.origin);
        existing.data("entity", def.data.entity);
        existing.data("entityId", def.data.entityId);
        existing.classes(def.classes);
        const current = existing.parent().first();
        if ((current.nonempty() ? current.id() : null) !== parent) {
          existing.move({ parent });
          const container = parent === null ? null : cy.getElementById(parent);
          // move() re-creates the node, so look it up again.
          const moved = cy.getElementById(def.data.id);
          if (container?.nonempty()) moved.position({ ...container.position() });
          fresh = fresh.union(moved);
        }
      }

      for (const def of graph.edges) {
        const existing = cy.getElementById(def.data.id);
        if (
          existing.nonempty() &&
          (existing.data("source") !== def.data.source || existing.data("target") !== def.data.target)
        ) {
          cy.remove(existing);
        }
        if (cy.getElementById(def.data.id).empty()) cy.add(def);
        else cy.getElementById(def.data.id).classes(def.classes);
      }
    });

    const unplaced = applySaved(fresh.nodes());
    applyView();
    return unplaced;
  }

  /**
   * Move leaves to their saved positions. Compound networks follow their services, so they never
   * take one. Saved positions are rounded to a tenth, so smaller differences are left alone.
   */
  function applySaved(fresh: NodeCollection): NodeCollection {
    const saved = new Map(positions.map((p) => [nodeId(p.entity, p.id), p]));
    let unplaced = cy.collection();
    cy.nodes()
      .filter((n) => !n.isParent())
      .forEach((n) => {
        const p = saved.get(n.id());
        if (!p) {
          if (fresh.contains(n)) unplaced = unplaced.union(n);
          return;
        }
        const at = n.position();
        if (Math.abs(at.x - p.x) > 0.06 || Math.abs(at.y - p.y) > 0.06) n.position({ x: p.x, y: p.y });
      });
    return unplaced.nodes();
  }

  /** Start new top-level nodes beside the map, clear of what is already placed. */
  function startBeside(fresh: NodeCollection): void {
    const placed = cy.nodes().not(fresh);
    if (placed.empty()) return;
    const box = placed.boundingBox({});
    fresh
      .filter((n) => n.parent().empty() && !n.isParent())
      .forEach((n, i) => {
        n.position({ x: box.x2 + 120, y: box.y1 + 60 + i * 120 });
      });
  }

  function refresh(): void {
    const fresh = sync();
    if (fresh.empty()) return;
    // Even a majority-fresh import must keep every previously arranged leaf pinned.
    // A full layout is appropriate only when there is no prior leaf to preserve.
    const hasExistingLeaf = cy
      .nodes()
      .not(fresh)
      .nodes()
      .filter((n) => !n.isParent())
      .nonempty();
    withAllLabels(() => {
      if (hasExistingLeaf) {
        startBeside(fresh);
        place(cy, fresh);
      } else layoutAll(cy);
    });
    persist("merge");
    if (!hasExistingLeaf) {
      needsFit = true;
      fitWhenSized();
    }
  }

  /**
   * The snapshot the chosen view shows. A deleted scenario falls back to As-Is. Fills the view list
   * and the metrics line, and locks dragging outside As-Is.
   */
  function viewSnapshot(asIs: Snapshot): Snapshot {
    if (view.kind !== "as-is" && !asIs.scenarios.some((x) => view.kind !== "as-is" && x.id === view.scenarioId)) {
      view = { kind: "as-is" };
    }
    const value = view.kind === "as-is" ? "as-is" : `${view.kind}:${String(view.scenarioId)}`;
    viewSelect.replaceChildren(
      option("as-is", "As-Is", value === "as-is"),
      ...asIs.scenarios.flatMap((x) => [
        option(`to-be:${String(x.id)}`, `To-Be: ${x.name}`, value === `to-be:${String(x.id)}`),
        option(`compare:${String(x.id)}`, `Compare: ${x.name}`, value === `compare:${String(x.id)}`),
      ]),
    );
    viewSelect.value = value;
    viewSelect.disabled = asIs.scenarios.length === 0;
    cy.autoungrabify(view.kind !== "as-is");
    relayout.disabled = view.kind !== "as-is";
    const compareId = view.kind === "compare" ? view.scenarioId : null;
    proposals.show(
      compareId,
      compareId === null ? [] : asIs.scenarioChanges.filter((change) => change.scenarioId === compareId),
    );
    if (view.kind === "as-is") {
      comparison = null;
      metrics.hidden = true;
      return asIs;
    }
    const compared = compareScenario(asIs, view.scenarioId);
    comparison = view.kind === "compare" ? compared : null;
    const change = (a: number, b: number) =>
      `${String(a)} → ${String(b)} (${b - a > 0 ? "+" : b - a < 0 ? "−" : "±"}${String(Math.abs(b - a))})`;
    metrics.textContent =
      `Services ${change(compared.services.asIs, compared.services.toBe)}; ` +
      `cross-domain connections ${change(compared.crossDomain.asIs, compared.crossDomain.toBe)}` +
      (view.kind === "compare"
        ? ". Green: added or merged into; purple dashed: re-homed; faded: retired (red) or merged away."
        : "");
    metrics.hidden = false;
    return view.kind === "compare" ? compared.overlay : applyScenario(asIs, view.scenarioId);
  }

  /** Redraw for another view, keeping the viewport so As-Is and To-Be line up. */
  function switchView(persistPositions = false): void {
    pendingVisibleNode = null;
    chainRoot = null;
    selectedNode = null;
    cy.elements().remove();
    const fresh = sync();
    if (fresh.nonempty()) {
      withAllLabels(() => {
        if (fresh.length === cy.nodes().filter((n) => !n.isParent()).length) layoutAll(cy);
        else {
          startBeside(fresh);
          place(cy, fresh);
        }
      });
      if (persistPositions) persist("none");
    }
  }

  function showAsIs(): void {
    if (view.kind === "as-is") return;
    view = { kind: "as-is" };
    switchView();
  }

  function resolveOrigin(origin: GraphOrigin): GraphNode | undefined {
    return graph.nodes.find((candidate) => {
      const current = candidate.data.origin;
      return origin.kind === "planned"
        ? current.kind === "planned" && current.scenarioId === origin.scenarioId && current.changeId === origin.changeId
        : current.kind === "baseline" && current.entity === origin.entity && current.entityId === origin.entityId;
    });
  }

  function inspectOrigin(origin: GraphOrigin): boolean {
    const node = resolveOrigin(origin);
    if (!node || !cy.getElementById(node.data.id).visible()) return false;
    selectedNode = node.data.id;
    applyView();
    openNode(node);
    return true;
  }

  function selectOrigin(origin: GraphOrigin): "selected" | "hidden" | "absent" {
    const node = resolveOrigin(origin);
    if (!node) return "absent";
    if (!cy.getElementById(node.data.id).visible()) return "hidden";
    select(node.data.entity, node.data.entityId);
    return "selected";
  }

  function revealOrigin(origin: GraphOrigin): boolean {
    const node = resolveOrigin(origin);
    if (!node) return false;
    if (focus && !cy.getElementById(node.data.id).visible()) {
      focus = null;
      focusReturn = null;
    }
    reveal(node.data.entity, node.data.entityId);
    return true;
  }

  function revealDependency(consumer: number, provider: number): boolean {
    const consumerNode = nodeId("service", consumer);
    const providerNode = nodeId("service", provider);
    const segments = graph.edges.filter(
      (edge) => edge.data.consumer === consumerNode && edge.data.provider === providerNode,
    );
    if (!segments.length) return false;
    if (!focusReturn) focusReturn = captureView();
    focus = { kind: "depends-on", subject: consumerNode, depth: 1 };
    selectedNode = consumerNode;
    chainRoot = null;
    focusNotice = "";
    applyView();
    const route = new Set(segments.flatMap((edge) => [edge.data.id, edge.data.source, edge.data.target]));
    cy.resize();
    cy.fit(
      cy.elements().filter((element) => route.has(element.id())),
      FIT_MARGIN * 2,
    );
    applyZoom();
    return true;
  }

  function reset(): void {
    ++exportEpoch;
    exporting = false;
    exportStatus.textContent = "";
    element.setAttribute("aria-busy", "false");
    ++navigationIntent;
    pendingVisibleNode = null;
    focus = null;
    focusReturn = null;
    focusNotice = "";
    findResults.replaceChildren();
    view = { kind: "as-is" };
    showFoundational = false;
    foundationalBox.checked = false;
    chainRoot = null;
    selectedNode = null;
    for (const select of scopeSelects) select.value = "";
    cy.elements().remove();
    const fresh = sync();
    if (fresh.nonempty()) {
      withAllLabels(() => {
        if (fresh.length === cy.nodes().filter((n) => !n.isParent()).length) layoutAll(cy);
        else {
          startBeside(fresh);
          place(cy, fresh);
        }
      });
      // Laying out an opened dataset is not an edit the user can undo.
      persist("none");
    }
    needsFit = true;
    fitWhenSized();
  }

  function captureView(): MapViewState {
    return {
      view: { ...view },
      filter: { ...filter },
      chainRoot,
      selectedNode,
      foundational: showFoundational,
      zoom: cy.zoom(),
      pan: { ...cy.pan() },
      focus: focus ? { ...focus } : null,
      ...(view.kind === "compare" ? { proposals: proposals.capture() } : {}),
      focusReturn: focusReturn ? { ...focusReturn, focusReturn: null } : null,
    };
  }
  function restoreView(saved: MapViewState, persistPositions = false): void {
    // Back restores an exact historical viewport even if a resize is still queued.
    pendingVisibleNode = null;
    focus = null;
    focusReturn = null;
    focusNotice = "";
    const changedPerspective =
      view.kind !== saved.view.kind ||
      (view.kind !== "as-is" && saved.view.kind !== "as-is" && view.scenarioId !== saved.view.scenarioId);
    if (changedPerspective) {
      view = saved.view;
      switchView(persistPositions);
    }
    showFilterChoices(saved.filter, saved.foundational);
    filter = readFilter();
    chainRoot = saved.chainRoot;
    selectedNode = saved.selectedNode === undefined ? saved.chainRoot : saved.selectedNode;
    focus = saved.focus;
    focusReturn = saved.focus ? (saved.focusReturn ?? { ...saved, focus: null, focusReturn: null }) : null;
    showFoundational = saved.foundational;
    foundationalBox.checked = showFoundational;
    applyView();
    // An unavailable historical focus has just restored its unfocused framing in applyView.
    if (saved.focus === null || focus !== null) {
      cy.zoom(saved.zoom);
      cy.pan(saved.pan);
    }
    if (saved.proposals) proposals.restore(saved.proposals);
  }
  function mapDimensions(fallback?: { width: number; height: number }): { width: number; height: number } {
    if (canvas.clientWidth > 1 && canvas.clientHeight > 1) {
      lastVisibleDimensions = { width: canvas.clientWidth, height: canvas.clientHeight };
      return lastVisibleDimensions;
    }
    if (lastVisibleDimensions) return lastVisibleDimensions;
    if (fallback) return fallback;
    throw new Error("Open the map to establish its framing before saving a view.");
  }

  function cachedIdentities(): MapViewContext["exchangeIdentities"] {
    const entries = new Map<ExchangeTable, ReadonlyMap<string, string>>();
    return (table) => {
      const current = entries.get(table);
      if (current) return current;
      const loaded = ctx.exchangeIdentities(table);
      entries.set(table, loaded);
      return loaded;
    };
  }

  function captureViewpoint(): Viewpoint {
    return createViewpoint(captureView(), graph, mapDimensions(), cachedIdentities());
  }

  function restoreViewpoint(definition: Viewpoint): boolean {
    const asIs = ctx.snapshot();
    const resolved = resolveViewpoint(
      definition,
      cachedIdentities(),
      (wanted) => {
        if (wanted.kind === "as-is") return buildGraph(asIs);
        return buildGraph(
          wanted.kind === "compare"
            ? compareScenario(asIs, wanted.scenarioId).overlay
            : applyScenario(asIs, wanted.scenarioId),
        );
      },
      mapDimensions(definition.framing),
    );
    restoreView(resolved.state, false);
    return resolved.resized;
  }

  function assessmentView(includeMap: boolean, includePathScope = false): AssessmentMapView {
    if (snapshot === null) throw new Error("The map is unavailable.");
    const visibleNodes = new Set(cy.nodes(":visible").map((node) => node.id()));
    const edges = new Set(cy.edges(":visible").map((edge) => edge.id()));
    const visibleDependencies = new Set(
      graph.edges.filter((edge) => edges.has(edge.data.id)).map((edge) => edge.data.dependency),
    );
    let svg: string | null = null;
    if (includeMap && hasVisibleNodes()) {
      const { marking, caveat, frame, measure } = prepareExport();
      svg = svgDocument(
        renderCapture(frame, () => sceneFromMap(cy, 2, measure)),
        marking,
        caveat,
        frame,
      );
    }
    const scope = { view: { ...view }, snapshot, visibleNodes, visibleDependencies, svg, scopeNotes };
    if (!includePathScope) return scope;

    const hiddenFoundationalDependencies = new Set<string>();
    const blocked = new Set<string>();
    for (const { data } of graph.edges) {
      if (!data.foundational || visibleDependencies.has(data.dependency)) continue;
      const edge = cy.getElementById(data.id);
      if (
        edge.hasClass("hidden") &&
        !edge.hasClass("filtered") &&
        visibleNodes.has(data.source) &&
        visibleNodes.has(data.target)
      )
        hiddenFoundationalDependencies.add(data.dependency);
      else blocked.add(data.dependency);
    }
    // Both drawable segments of a CDS dependency must be available in this scope.
    for (const key of blocked) hiddenFoundationalDependencies.delete(key);
    return { ...scope, hiddenFoundationalDependencies };
  }
  function reveal(entity: MapEntity, id: number): void {
    pendingVisibleNode = null;
    const node = graph.nodes.find((item) => item.data.id === nodeId(entity, id));
    if (!node) return;
    if (focus === null && !cy.getElementById(node.data.id).visible()) {
      for (const select of scopeSelects) select.value = "";
      filter = {};
    }
    selectedNode = node.data.id;
    applyView();
    if (focus === null) cy.center(cy.getElementById(node.data.id));
  }
  function select(entity: MapEntity, id: number): void {
    const node = graph.nodes.find((item) => item.data.id === nodeId(entity, id));
    selectedNode = node?.data.id ?? null;
    if (pendingVisibleNode !== selectedNode) pendingVisibleNode = null;
    applyView();
  }
  return {
    element,
    findRecords,
    refresh,
    reset,
    settlePendingPlacement,
    showAsIs,
    inspectOrigin,
    revealOrigin,
    revealDependency,
    selectedOrigin,
    selectOrigin,
    captureView,
    restoreView,
    captureViewpoint,
    restoreViewpoint,
    assessmentView,
    reveal,
    select,
  };
}
