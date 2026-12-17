const CARD_TYPE = "custom:header-position-card";
const BREAKPOINTS = ["mobile", "tablet", "desktop", "wide", "custom"];
const SCOPE_RANK = { page: 1, dashboard: 2, global: 3 };
const MOBILE_MAX_WIDTH = 767;
const STYLE_ID = "header-position-card-style";
const LEGACY_STYLE_IDS = [
  "header-position-card-tab-style",
  "header-position-card-minimal-style",
];
const DESIGN_ATTR = "data-header-position";
const GLOBAL_STORAGE_KEY = "header-position-card-global";

// Home Assistant exposes the device insets as --safe-area-inset-*. The
// companion apps feed them through --app-safe-area-inset-* (in px), otherwise
// they fall back to env(). env() alone is unreliable in the Android WebView, so
// always read the HA variables first.
const SAFE_TOP = "var(--safe-area-inset-top, env(safe-area-inset-top, 0px))";
const SAFE_BOTTOM =
  "var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px))";

function isIos() {
  const ua = navigator.userAgent;
  // iPadOS 13+ reports itself as "Macintosh"
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
  );
}

// iOS: the home indicator stays reachable with half of its inset.
// Android (gesture / navigation bar) and everything else: the full inset.
const BOTTOM_INSET = isIos() ? `calc(${SAFE_BOTTOM} * 0.5)` : SAFE_BOTTOM;

const TAB_ACTIVE_CSS = `
  [${DESIGN_ATTR}] ha-tab-group-tab[active] {
      border-block-end: none !important;
      border-block-start: 2px solid var(--ha-tab-indicator-color, var(--primary-color)) !important;
  }
`;
const HEADER_PROPS = [
  "top",
  "bottom",
  "position",
  "padding",
  "padding-top",
  "padding-bottom",
  "left",
  "right",
  "width",
  "background",
  "border",
  "box-shadow",
  "z-index",
  "margin",
];

function normalizeStyle(style) {
  const list = Array.isArray(style)
    ? style
    : style === undefined || style === null
      ? []
      : [style];
  return list
    .map((s) => String(s).toLowerCase())
    .filter((s) => s && s !== "none");
}

function normalizeConfig(config) {
  const newConfig = { ...config, Style: normalizeStyle(config?.Style) };

  if (!["default", "minimal"].includes(newConfig.Design)) {
    newConfig.Design = "default";
  }

  const customWidth = Number(newConfig.custom_width);
  newConfig.custom_width = Number.isFinite(customWidth) ? customWidth : 0;

  return newConfig;
}

function bpScope(config, bp) {
  if (config?.[`global_${bp}`] === true) return "global";
  if (config?.[`dashboard_${bp}`] === true) return "dashboard";
  if (config?.Style?.includes(bp)) return "page";
  return null;
}

function hasScope(config, prefix) {
  return BREAKPOINTS.some((bp) => config?.[`${prefix}_${bp}`] === true);
}

function bpInRange(bp, width, config) {
  switch (bp) {
    case "mobile":
      return width <= MOBILE_MAX_WIDTH;
    case "tablet":
      return width >= 768 && width <= 1023;
    case "desktop":
      return width >= 1024 && width <= 1279;
    case "wide":
      return width >= 1280;
    case "custom":
      return width >= config.custom_width;
    default:
      return false;
  }
}

function matchScope(config, width = window.innerWidth) {
  if (!config) return null;
  let scope = null;

  for (const bp of BREAKPOINTS) {
    const s = bpScope(config, bp);
    if (!s || !bpInRange(bp, width, config)) continue;
    if (!scope || SCOPE_RANK[s] > SCOPE_RANK[scope]) scope = s;
  }
  return scope;
}

function loadGlobal() {
  try {
    const raw = localStorage.getItem(GLOBAL_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function saveGlobal(entry) {
  try {
    if (entry) localStorage.setItem(GLOBAL_STORAGE_KEY, JSON.stringify(entry));
    else localStorage.removeItem(GLOBAL_STORAGE_KEY);
  } catch (e) {
    // storage unavailable (private mode etc.) – global mode stays per session
  }
}

class HeaderPosition {
  constructor() {
    // card instances currently attached to the DOM (= the visible view)
    this._cards = new Set();
    // { source: dashboard url path, config } of the last seen global card
    this._global = loadGlobal();
    this._scanCache = new WeakMap();
    this._styled = new Map();
    this._viewContainer = null;
    this._state = null;
    this._checkTimer = null;
    this._observer = null;
    this._panelObserver = null;
    this._observedPanel = null;
    this._rootObserver = null;
    this._observedRoot = null;
    this._toolbar = null;
    this._scrollListener = null;
    this._clickHandler = null;
    this._boundSchedule = () => this.scheduleCheck();
    this._boundResize = () => this.scheduleCheck(100);
  }

  get _haMainRoot() {
    return document
      .querySelector("home-assistant")
      ?.shadowRoot?.querySelector("home-assistant-main")?.shadowRoot;
  }

  get _lovelacePanel() {
    return this._haMainRoot?.querySelector("ha-panel-lovelace");
  }

  register(card) {
    this._cards.delete(card);
    this._cards.add(card);
    this.scheduleCheck();
  }

  unregister(card) {
    if (this._cards.delete(card)) this.scheduleCheck();
  }

  listen() {
    window.addEventListener("location-changed", this._boundSchedule);
    window.addEventListener("popstate", this._boundSchedule);
    window.addEventListener("resize", this._boundResize);
    this.startObserver();
  }

  startObserver(attempt = 0) {
    if (this._observer) return;

    const target = this._haMainRoot;
    if (!target) {
      if (attempt < 50) {
        setTimeout(() => this.startObserver(attempt + 1), 200);
      }
      return;
    }

    this._observer = new MutationObserver(this._boundSchedule);
    this._observer.observe(target, { childList: true, subtree: true });
    this.scheduleCheck();
  }

  isEditMode() {
    const edit = this._lovelacePanel?.lovelace?.editMode;
    if (typeof edit === "boolean") return edit;
    return new URLSearchParams(window.location.search).get("edit") === "1";
  }

  scheduleCheck(delay = 50) {
    clearTimeout(this._checkTimer);
    this._checkTimer = setTimeout(() => this._check(), delay);
  }

  _check(attempt = 0) {
    const panel = this._lovelacePanel;
    const root =
      panel?.shadowRoot?.querySelector("hui-root")?.shadowRoot || null;
    this._observePanel(panel);
    this._observeRoot(root);

    const header = root?.querySelector(".header") || null;
    const lovelace = panel?.lovelace;

    if (panel && (!lovelace?.config || !header)) {
      if (attempt < 20) {
        this._checkTimer = setTimeout(() => this._check(attempt + 1), 250);
      }
      return;
    }

    if (lovelace) this._rememberGlobal(lovelace);

    const match = header ? this._resolve(lovelace.config) : null;
    this._apply(match, match ? header : null);
  }

  // Which configuration applies to the dashboard that is shown right now:
  // 1. a card on the current view (any scope, also the editor preview)
  // 2. a card somewhere on this dashboard with "dashboard" or "global" scope
  // 3. the last known global card from any dashboard
  _resolve(lovelaceConfig) {
    const width = window.innerWidth;

    for (const card of [...this._cards].reverse()) {
      const scope = matchScope(card.positionConfig, width);
      if (scope) return { config: card.positionConfig, scope };
    }

    const { dashboard } = this._scan(lovelaceConfig);
    const dashboardScope = matchScope(dashboard, width);
    if (dashboardScope === "dashboard" || dashboardScope === "global") {
      return { config: dashboard, scope: dashboardScope };
    }

    const globalConfig = this._global?.config;
    if (matchScope(globalConfig, width) === "global") {
      return { config: globalConfig, scope: "global" };
    }

    return null;
  }

  _rememberGlobal(lovelace) {
    const source = lovelace.urlPath || "lovelace";
    const found = this._scan(lovelace.config).global;

    if (found) {
      const entry = { source, config: found };
      if (JSON.stringify(entry) !== JSON.stringify(this._global)) {
        this._global = entry;
        saveGlobal(entry);
      }
    } else if (this._global?.source === source) {
      // the global card was removed from (or disabled on) its dashboard
      this._global = null;
      saveGlobal(null);
    }
  }

  _scan(lovelaceConfig) {
    let result = this._scanCache.get(lovelaceConfig);
    if (!result) {
      result = { dashboard: null, global: null };
      this._collectCards(lovelaceConfig, result);
      this._scanCache.set(lovelaceConfig, result);
    }
    return result;
  }

  _collectCards(node, result, depth = 0) {
    if (!node || typeof node !== "object" || depth > 12) return;

    if (!Array.isArray(node) && node.type === CARD_TYPE) {
      const config = normalizeConfig(node);
      if (!result.dashboard && hasScope(config, "dashboard")) {
        result.dashboard = config;
      }
      if (!result.global && hasScope(config, "global")) {
        result.global = config;
      }
    }

    for (const value of Object.values(node)) {
      if (result.dashboard && result.global) return;
      this._collectCards(value, result, depth + 1);
    }
  }

  _observePanel(panel) {
    if (panel === this._observedPanel) return;

    if (this._panelObserver) {
      this._panelObserver.disconnect();
      this._panelObserver = null;
    }
    this._observedPanel = null;
    if (!panel?.shadowRoot) return;

    this._observedPanel = panel;
    this._panelObserver = new MutationObserver(this._boundSchedule);
    this._panelObserver.observe(panel.shadowRoot, { childList: true });
  }

  _observeRoot(root) {
    if (root === this._observedRoot) return;

    if (this._rootObserver) {
      this._rootObserver.disconnect();
      this._rootObserver = null;
    }
    this._observedRoot = root;
    if (!root) return;

    // catches edit mode toggles and re-rendered headers
    this._rootObserver = new MutationObserver(this._boundSchedule);
    this._rootObserver.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class"],
    });
  }

  _apply(match, header) {
    const edit = this.isEditMode();
    const design = match?.config.Design === "minimal" ? "minimal" : "default";
    const viewContainer =
      header?.getRootNode().querySelector("hui-view-container") || null;
    const toolbar =
      header && design === "minimal" && !edit
        ? header.querySelector(".toolbar")
        : null;
    const state = JSON.stringify([match, edit]);

    const unchanged =
      state === this._state &&
      viewContainer === this._viewContainer &&
      toolbar === this._toolbar &&
      (header
        ? this._styled.size === 1 &&
          this._styled.get(header) === design &&
          Boolean(header.querySelector(`#${STYLE_ID}`))
        : this._styled.size === 0);
    if (unchanged) return;
    this._state = state;

    for (const element of [...this._styled.keys()]) {
      if (element !== header) this._resetHeaderElement(element);
    }
    if (header) this._styleHeader(header, design, edit);
    this._styleViewContainer(viewContainer, design, edit);
    this._setScrollCollapse(toolbar);
  }

  _styleHeader(element, design, edit) {
    const previous = this._styled.get(element);
    if (previous && previous !== design) this._resetHeaderElement(element);
    this._styled.set(element, design);
    element.setAttribute(DESIGN_ATTR, design);

    const css =
      design === "minimal"
        ? this._styleHeaderMinimal(element, edit)
        : this._styleHeaderDefault(element);

    let styleEl = element.querySelector(`#${STYLE_ID}`);
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = STYLE_ID;
      element.appendChild(styleEl);
    }
    if (styleEl.textContent !== css) styleEl.textContent = css;
  }

  _styleHeaderDefault(element) {
    const s = element.style;
    s.setProperty("top", "auto", "important");
    s.setProperty("bottom", "0", "important");
    s.setProperty("position", "fixed", "important");
    s.setProperty("padding-top", "0", "important");
    s.setProperty("padding-bottom", BOTTOM_INSET, "important");

    return `
      [${DESIGN_ATTR}="default"] .toolbar {
          border-bottom: none !important;
          border-top: 1px solid var(--divider-color, rgba(0, 0, 0, 0.12)) !important;
      }
      ${TAB_ACTIVE_CSS}
    `;
  }

  _styleHeaderMinimal(element, edit) {
    const headerBg = edit
      ? "var(--app-header-edit-background-color, #455a64)"
      : "transparent";
    const toolbarBg = edit
      ? "transparent"
      : "var(--app-header-background-color, var(--primary-background-color))";
    const toolbarRadius = edit ? "0" : "20px";
    // In edit mode the tab bar sits below the toolbar, so the inset belongs
    // to the header itself; the floating pill carries it as margin instead.
    const headerPaddingBottom = edit ? BOTTOM_INSET : "0";
    const toolbarMargin = edit
      ? "0"
      : `4px 16px calc(4px + ${BOTTOM_INSET}) 16px`;
    const toolbarShadow = edit ? "none" : "0 2px 8px rgba(0, 0, 0, 0.15)";

    const s = element.style;
    s.setProperty("top", "auto", "important");
    s.setProperty("bottom", "0", "important");
    s.setProperty("position", "fixed", "important");
    s.setProperty("left", "var(--ha-sidebar-width, 0px)", "important");
    s.setProperty("right", "0", "important");
    s.setProperty("width", "auto", "important");
    s.setProperty("padding", `0 0 ${headerPaddingBottom} 0`, "important");
    s.setProperty("margin", "0", "important");
    s.setProperty("background", headerBg, "important");
    s.setProperty("border", "none", "important");
    s.setProperty("box-shadow", "none", "important");
    s.setProperty("z-index", "999", "important");

    return `
      [${DESIGN_ATTR}="minimal"] .toolbar {
          background: ${toolbarBg} !important;
          border-radius: ${toolbarRadius} !important;
          width: auto !important;
          margin: ${toolbarMargin} !important;
          border: none !important;
          box-shadow: ${toolbarShadow} !important;
          transition: all 0.3s ease !important;
          overflow: hidden !important;
      }
      [${DESIGN_ATTR}="minimal"] .toolbar > * {
          transition: all 0.3s ease !important;
      }
      @media (max-width: ${MOBILE_MAX_WIDTH}px) {
          [${DESIGN_ATTR}="minimal"] .toolbar.collapsed {
              border-radius: 50% !important;
              width: 48px !important;
              height: 48px !important;
              display: flex !important;
              align-items: center !important;
              justify-content: center !important;
              padding: 0 !important;
          }
          [${DESIGN_ATTR}="minimal"] .toolbar.collapsed > *:not(:first-child) {
              display: none !important;
          }
          [${DESIGN_ATTR}="minimal"] .toolbar.collapsed > :first-child {
              margin: 0 !important;
              padding: 0 !important;
          }
      }
      [${DESIGN_ATTR}="minimal"] ha-tab-group {
          --ha-tab-group-border-radius: ${toolbarRadius} !important;
      }
      ${TAB_ACTIVE_CSS}
    `;
  }

  // The header moved to the bottom: drop the top space HA reserves for it and
  // reserve the same space at the bottom so the last cards stay visible.
  _styleViewContainer(container, design, edit) {
    if (this._viewContainer && this._viewContainer !== container) {
      this._viewContainer.style.removeProperty("padding-top");
      this._viewContainer.style.removeProperty("padding-bottom");
    }
    this._viewContainer = container;
    if (!container) return;

    const gap = design === "minimal" && !edit ? " + 8px" : "";
    const tabBar = edit ? " + var(--tab-bar-height, 56px) - 2px" : "";

    container.style.setProperty(
      "padding-top",
      `calc(${SAFE_TOP} + var(--view-container-padding-top, 0px))`,
      "important",
    );
    container.style.setProperty(
      "padding-bottom",
      `calc(var(--header-height, 56px)${gap}${tabBar} + ${BOTTOM_INSET} + var(--view-container-padding-bottom, 0px))`,
      "important",
    );
  }

  _setScrollCollapse(toolbar) {
    if (toolbar === this._toolbar) return;
    this._removeScrollCollapse();
    if (!toolbar) return;

    this._toolbar = toolbar;
    let collapsed = false;
    let expanded = false;
    let lastScrollY = window.scrollY;

    const setCollapsed = (value) => {
      collapsed = value;
      toolbar.classList.toggle("collapsed", value);
    };

    this._scrollListener = () => {
      const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
      const delta = scrollY - lastScrollY;
      lastScrollY = scrollY;

      if (window.innerWidth > MOBILE_MAX_WIDTH || expanded || delta === 0) {
        return;
      }

      const maxScroll =
        document.documentElement.scrollHeight -
        document.documentElement.clientHeight;
      if (scrollY <= 0) {
        if (collapsed) setCollapsed(false);
        return;
      }
      // fractional device pixel ratios rarely reach maxScroll exactly
      if (scrollY >= maxScroll - 1) return;

      if (delta > 0 && !collapsed) setCollapsed(true);
      else if (delta < 0 && collapsed) setCollapsed(false);
    };

    this._clickHandler = (e) => {
      if (!collapsed) return;

      if (!expanded) {
        e.stopImmediatePropagation();
        e.preventDefault();
        expanded = true;
        toolbar.classList.remove("collapsed");
        toolbar.classList.add("expanded");
      } else {
        expanded = false;
        collapsed = false;
        toolbar.classList.remove("collapsed", "expanded");
      }
    };

    toolbar.addEventListener("click", this._clickHandler, true);
    window.addEventListener("scroll", this._scrollListener, { passive: true });
  }

  _removeScrollCollapse() {
    if (this._scrollListener) {
      window.removeEventListener("scroll", this._scrollListener);
      this._scrollListener = null;
    }
    if (this._toolbar) {
      if (this._clickHandler) {
        this._toolbar.removeEventListener("click", this._clickHandler, true);
      }
      this._toolbar.classList.remove("collapsed", "expanded");
    }
    this._clickHandler = null;
    this._toolbar = null;
  }

  _resetHeaderElement(header) {
    this._styled.delete(header);
    HEADER_PROPS.forEach((prop) => header.style.removeProperty(prop));
    header.removeAttribute(DESIGN_ATTR);

    [STYLE_ID, ...LEGACY_STYLE_IDS].forEach((id) =>
      header.querySelector(`#${id}`)?.remove(),
    );
    header.querySelector(".toolbar")?.classList.remove("collapsed", "expanded");
  }
}

if (!window.headerPosition) {
  window.headerPosition = new HeaderPosition();
  window.headerPosition.listen();
}

class HeaderPositionCard extends HTMLElement {
  setConfig(config) {
    this.positionConfig = normalizeConfig(config);
    if (this.isConnected) window.headerPosition.register(this);
  }

  connectedCallback() {
    if (this.positionConfig) window.headerPosition.register(this);
  }

  disconnectedCallback() {
    window.headerPosition.unregister(this);
  }

  set hass(hass) {
    if (!window.headerPosition.isEditMode()) {
      this.style.display = "none";
      return;
    }

    this.style.display = "";
    if (!this._rendered) {
      this._rendered = true;
      this.innerHTML =
        "<ha-card><div class='card-content'>Header Position Card</div></ha-card>";
    }
  }

  getCardSize() {
    return 1;
  }

  static getConfigElement() {
    return document.createElement("header-position-editor");
  }

  static getStubConfig() {
    return { Style: [], Design: "default" };
  }
}

class HeaderPositionEditor extends HTMLElement {
  constructor() {
    super();
    this._config = {};
    this._hass = null;
  }

  set hass(hass) {
    this._hass = hass;
    this._updateForm();
  }

  setConfig(config) {
    this._config = config || {};
    this._updateForm();
  }

  _getSchemaForBreakpoint(bp) {
    return [
      {
        name: `mode_${bp}`,
        selector: {
          select: {
            mode: "dropdown",
            options: [
              { value: "off", label: "Off" },
              { value: "page", label: "Page" },
              { value: "dashboard", label: "Dashboard" },
              { value: "global", label: "Global" },
            ],
          },
        },
        label: "Apply to",
      },
    ];
  }

  _getCustomSchema(data) {
    const schema = this._getSchemaForBreakpoint("custom");

    if (data.mode_custom && data.mode_custom !== "off") {
      schema.push({
        name: "custom_width",
        selector: {
          number: {
            min: 0,
            max: 10000,
            unit_of_measurement: "px",
            mode: "box",
          },
        },
        label: "Min Width",
      });
    }

    return schema;
  }

  _updateForm() {
    if (!this._hass || !this._config) return;
    if (!this._built) this._build();
    this._sync();
  }

  _build() {
    this._built = true;
    this._forms = {};
    this._last = {};
    this.innerHTML = "";

    const container = document.createElement("div");
    container.style.display = "flex";
    container.style.flexDirection = "column";

    const mainTitle = document.createElement("h3");
    mainTitle.textContent = "Header Position Card Configuration";
    mainTitle.style.margin = "0 0 16px 0";
    container.appendChild(mainTitle);

    const addSection = (key, title) => {
      const section = document.createElement("div");
      section.style.borderBottom = "1px solid var(--divider-color)";
      section.style.paddingBottom = "12px";
      section.style.marginBottom = "12px";

      const h = document.createElement("h4");
      h.textContent = title;
      h.style.margin = "0 0 8px 0";
      h.style.opacity = "0.8";
      section.appendChild(h);

      const form = document.createElement("ha-form");
      form.computeLabel = (sch) => sch.label;
      form.addEventListener("value-changed", this._configChanged.bind(this));
      section.appendChild(form);

      container.appendChild(section);
      this._forms[key] = form;
    };

    addSection("design", "Design");
    BREAKPOINTS.forEach((bp) =>
      addSection(bp, bp.charAt(0).toUpperCase() + bp.slice(1)),
    );

    this.appendChild(container);
  }

  _sync() {
    const base = { ...this._config, Style: normalizeStyle(this._config.Style) };

    const defs = {
      design: {
        data: { Design: base.Design || "default" },
        schema: [
          {
            name: "Design",
            selector: {
              select: {
                options: [
                  { value: "default", label: "Default" },
                  { value: "minimal", label: "Minimal (Floating)" },
                ],
              },
            },
            label: "Design Style",
          },
        ],
      },
    };

    BREAKPOINTS.forEach((bp) => {
      const data = { [`mode_${bp}`]: bpScope(base, bp) || "off" };
      if (bp === "custom" && data.mode_custom !== "off") {
        const width = Number(base.custom_width);
        data.custom_width = Number.isFinite(width) ? width : 0;
      }
      defs[bp] = {
        data,
        schema:
          bp === "custom"
            ? this._getCustomSchema(data)
            : this._getSchemaForBreakpoint(bp),
      };
    });

    Object.entries(defs).forEach(([key, def]) => {
      const form = this._forms[key];
      const last = (this._last[key] = this._last[key] || {});

      if (form.hass !== this._hass) form.hass = this._hass;

      const schemaJson = JSON.stringify(def.schema);
      if (last.schema !== schemaJson) {
        last.schema = schemaJson;
        form.schema = def.schema;
      }

      const dataJson = JSON.stringify(def.data);
      if (last.data !== dataJson) {
        last.data = dataJson;
        form.data = def.data;
      }
    });
  }

  _configChanged(e) {
    const config = { ...this._config, ...e.detail.value };
    let style = normalizeStyle(config.Style);

    BREAKPOINTS.forEach((bp) => {
      const mode = config[`mode_${bp}`];
      delete config[`mode_${bp}`];
      if (mode === undefined) return;

      style = style.filter((s) => s !== bp);
      if (mode === "page") style.push(bp);

      if (mode === "dashboard") config[`dashboard_${bp}`] = true;
      else delete config[`dashboard_${bp}`];

      if (mode === "global") config[`global_${bp}`] = true;
      else delete config[`global_${bp}`];
    });
    config.Style = style;

    if (!["default", "minimal"].includes(config.Design)) {
      config.Design = "default";
    }

    if (JSON.stringify(config) === JSON.stringify(this._config)) return;

    this._config = config;

    this.dispatchEvent(
      new CustomEvent("config-changed", {
        detail: { config },
        bubbles: true,
        composed: true,
      }),
    );
  }
}

if (!customElements.get("header-position-card")) {
  customElements.define("header-position-card", HeaderPositionCard);
  customElements.define("header-position-editor", HeaderPositionEditor);

  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "header-position-card",
    name: "Header Position Card",
    description:
      "Moves the dashboard header to the bottom, per page, per dashboard or globally",
  });
}
