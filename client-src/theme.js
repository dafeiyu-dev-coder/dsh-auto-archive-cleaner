// 「雾青极光」主题：所有颜色都收敛在 .aac-panel 的语义变量里。
// 默认值是当前暗色（DSH obsidian）兜底；支持 light-dark() 时跟随宿主 color-scheme。
const STYLE = `
      .aac-panel {
        --aac-text: #e8f2f4;
        --aac-muted: #93aab5;
        --aac-card: #0f1822;
        --aac-elevated: #142331;
        --aac-border: #25394a;
        --aac-border-strong: #3b5367;
        --aac-accent-a: #5eead4;
        --aac-accent-b: #7dd3fc;
        --aac-accent: #7dd3fc;
        --aac-button-ink: #042f2e;
        --aac-success: #86efac;
        --aac-warning: #fcd34d;
        --aac-danger: #fda4af;
        --aac-warning-ink: #3b2500;
        --aac-danger-ink: #3d0b16;
        --aac-focus: #7dd3fc;
        --aac-input-bg: #08131d;
        --aac-code-bg: #08111a;
        --aac-overlay: rgba(8, 17, 26, 0.7);
        --aac-shadow-color: rgba(0, 0, 0, 0.5);
        --aac-soft-shadow: rgba(0, 0, 0, 0.22);
        --aac-inner-highlight: rgba(255, 255, 255, 0.06);
        --aac-mono: ui-monospace, "SFMono-Regular", "Cascadia Code", Consolas, "Liberation Mono", monospace;
        position: relative;
        display: grid;
        gap: 18px;
        width: 100%;
        max-width: 1120px;
        min-width: 0;
        container-type: inline-size;
        container-name: aac;
        margin: 0 auto;
        padding: 2px 0 28px;
        color: var(--aac-text);
        font-family: inherit;
        font-size: 14px;
        line-height: 1.5;
        text-align: left;
        -webkit-font-smoothing: antialiased;
        isolation: isolate;
      }
      /* 外观三态：data-color-mode 由客户端按“跟随系统 / 白天 / 夜晚”解析。
         color-scheme 决定 light-dark() 的取值；下面的显式浅色变量同时作为旧引擎的白天兜底。 */
      .aac-panel[data-color-mode="light"] {
        color-scheme: light;
        --aac-text: #132a33;
        --aac-muted: #56707b;
        --aac-card: #ffffff;
        --aac-elevated: #f1f6f8;
        --aac-border: #d7e3e8;
        --aac-border-strong: #a4bdc7;
        --aac-accent-a: #0f766e;
        --aac-accent-b: #0369a1;
        --aac-accent: #0f766e;
        --aac-button-ink: #ffffff;
        --aac-success: #15803d;
        --aac-warning: #92400e;
        --aac-danger: #be123c;
        --aac-warning-ink: #ffffff;
        --aac-danger-ink: #ffffff;
        --aac-focus: #0f766e;
        --aac-input-bg: #f8fbfc;
        --aac-code-bg: #f1f6f8;
        --aac-overlay: rgba(255, 255, 255, 0.72);
        --aac-shadow-color: rgba(21, 58, 69, 0.16);
        --aac-soft-shadow: rgba(21, 58, 69, 0.08);
        --aac-inner-highlight: rgba(255, 255, 255, 0.9);
      }
      .aac-panel[data-color-mode="dark"] { color-scheme: dark; }
      /* 各功能区的语义色：不支持的宿主先用完整的暗色兜底，下面再切换为明暗自适应。 */
      .aac-panel [data-tone="ocean"] { --aac-tone: #93c5fd; --aac-tone-b: #60a5fa; }
      .aac-panel [data-tone="violet"] { --aac-tone: #c4b5fd; --aac-tone-b: #a78bfa; }
      .aac-panel [data-tone="emerald"] { --aac-tone: #6ee7b7; --aac-tone-b: #34d399; }
      .aac-panel [data-tone="amber"] { --aac-tone: #fbbf24; --aac-tone-b: #f59e0b; }
      .aac-panel [data-tone="sky"] { --aac-tone: #67e8f9; --aac-tone-b: #22d3ee; }
      .aac-panel [data-tone="rose"] { --aac-tone: #fda4af; --aac-tone-b: #fb7185; }
      .aac-panel [data-tone="teal"] { --aac-tone: #5eead4; --aac-tone-b: #2dd4bf; }
      .aac-panel[data-color-mode="light"] [data-tone="ocean"] { --aac-tone: #1d4ed8; --aac-tone-b: #2563eb; }
      .aac-panel[data-color-mode="light"] [data-tone="violet"] { --aac-tone: #6d28d9; --aac-tone-b: #7c3aed; }
      .aac-panel[data-color-mode="light"] [data-tone="emerald"] { --aac-tone: #047857; --aac-tone-b: #059669; }
      .aac-panel[data-color-mode="light"] [data-tone="amber"] { --aac-tone: #b45309; --aac-tone-b: #d97706; }
      .aac-panel[data-color-mode="light"] [data-tone="sky"] { --aac-tone: #0e7490; --aac-tone-b: #0891b2; }
      .aac-panel[data-color-mode="light"] [data-tone="rose"] { --aac-tone: #be123c; --aac-tone-b: #e11d48; }
      .aac-panel[data-color-mode="light"] [data-tone="teal"] { --aac-tone: #0f766e; --aac-tone-b: #0d9488; }
      @supports (color: light-dark(#000, #fff)) {
        .aac-panel {
          --aac-text: light-dark(#132a33, #e8f2f4);
          --aac-muted: light-dark(#56707b, #93aab5);
          --aac-card: light-dark(#ffffff, #0f1822);
          --aac-elevated: light-dark(#f1f6f8, #142331);
          --aac-border: light-dark(#d7e3e8, #25394a);
          --aac-border-strong: light-dark(#a4bdc7, #3b5367);
          --aac-accent-a: light-dark(#0f766e, #5eead4);
          --aac-accent-b: light-dark(#0369a1, #7dd3fc);
          --aac-accent: light-dark(#0f766e, #7dd3fc);
          --aac-button-ink: light-dark(#ffffff, #042f2e);
          --aac-success: light-dark(#15803d, #86efac);
          --aac-warning: light-dark(#92400e, #fcd34d);
          --aac-danger: light-dark(#be123c, #fda4af);
          --aac-warning-ink: light-dark(#ffffff, #3b2500);
          --aac-danger-ink: light-dark(#ffffff, #3d0b16);
          --aac-focus: light-dark(#0f766e, #7dd3fc);
          --aac-input-bg: light-dark(#f8fbfc, #08131d);
          --aac-code-bg: light-dark(#f1f6f8, #08111a);
          --aac-overlay: light-dark(rgba(255, 255, 255, 0.72), rgba(8, 17, 26, 0.7));
          --aac-shadow-color: light-dark(rgba(21, 58, 69, 0.16), rgba(0, 0, 0, 0.5));
          --aac-soft-shadow: light-dark(rgba(21, 58, 69, 0.08), rgba(0, 0, 0, 0.22));
          --aac-inner-highlight: light-dark(rgba(255, 255, 255, 0.9), rgba(255, 255, 255, 0.06));
        }
        .aac-panel [data-tone="ocean"] { --aac-tone: light-dark(#1d4ed8, #93c5fd); --aac-tone-b: light-dark(#2563eb, #60a5fa); }
        .aac-panel [data-tone="violet"] { --aac-tone: light-dark(#6d28d9, #c4b5fd); --aac-tone-b: light-dark(#7c3aed, #a78bfa); }
        .aac-panel [data-tone="emerald"] { --aac-tone: light-dark(#047857, #6ee7b7); --aac-tone-b: light-dark(#059669, #34d399); }
        .aac-panel [data-tone="amber"] { --aac-tone: light-dark(#b45309, #fbbf24); --aac-tone-b: light-dark(#d97706, #f59e0b); }
        .aac-panel [data-tone="sky"] { --aac-tone: light-dark(#0e7490, #67e8f9); --aac-tone-b: light-dark(#0891b2, #22d3ee); }
        .aac-panel [data-tone="rose"] { --aac-tone: light-dark(#be123c, #fda4af); --aac-tone-b: light-dark(#e11d48, #fb7185); }
        .aac-panel [data-tone="teal"] { --aac-tone: light-dark(#0f766e, #5eead4); --aac-tone-b: light-dark(#0d9488, #2dd4bf); }
      }
      .aac-panel, .aac-panel *, .aac-panel *::before, .aac-panel *::after { box-sizing: border-box; }
      .aac-panel h1, .aac-panel h2, .aac-panel h3, .aac-panel p { margin: 0; font-family: inherit; }
      .aac-panel [hidden] { display: none !important; }

      .aac-panel .aac-hero {
        position: relative;
        display: grid;
        gap: 18px;
        min-width: 0;
        padding: 24px;
        overflow: hidden;
        border: 1px solid var(--aac-border);
        border-radius: 22px;
        background-color: var(--aac-card);
        background-image:
          radial-gradient(560px 220px at 6% -30%, color-mix(in srgb, var(--aac-accent-a) 26%, transparent), transparent 70%),
          radial-gradient(520px 260px at 94% 0%, color-mix(in srgb, var(--aac-accent-b) 22%, transparent), transparent 72%);
        box-shadow: inset 0 1px 0 var(--aac-inner-highlight), 0 24px 64px -42px var(--aac-shadow-color), 0 2px 6px -4px var(--aac-soft-shadow);
      }
      .aac-panel .aac-hero__main {
        position: relative;
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 14px;
        min-width: 0;
      }
      .aac-panel .aac-hero__mark {
        display: grid;
        place-items: center;
        flex: none;
        width: 48px;
        height: 48px;
        border-radius: 14px;
        color: var(--aac-button-ink);
        background: linear-gradient(135deg, var(--aac-accent-a), var(--aac-accent-b));
        box-shadow: 0 12px 30px -12px color-mix(in srgb, var(--aac-accent-b) 70%, transparent);
      }
      .aac-panel .aac-hero__mark .aac-icon { width: 26px; height: 26px; }
      .aac-panel .aac-hero__copy { display: grid; gap: 3px; min-width: 0; flex: 1 1 260px; }
      .aac-panel .aac-eyebrow, .aac-panel .aac-kicker {
        font-family: var(--aac-mono);
        font-size: 11px;
        font-weight: 700;
        line-height: 1.4;
        letter-spacing: 0.13em;
        text-transform: uppercase;
        color: var(--aac-muted);
      }
      .aac-panel .aac-hero__title {
        color: var(--aac-text);
        font-size: clamp(25px, 3vw, 34px);
        font-weight: 720;
        line-height: 1.16;
        letter-spacing: -0.025em;
      }
      .aac-panel .aac-hero__subtitle {
        max-width: 640px;
        color: var(--aac-muted);
        font-size: 13px;
        line-height: 1.65;
      }
      .aac-panel .aac-hero__meta {
        position: relative;
        display: grid;
        gap: 12px;
        min-width: 0;
      }
      .aac-panel .aac-appearance {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 8px 12px;
        min-width: 0;
      }
      .aac-panel .aac-appearance__head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; min-width: 0; }
      .aac-panel .aac-appearance__caption {
        color: var(--aac-text);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.08em;
        line-height: 1.5;
      }
      .aac-panel .aac-appearance__hint { color: var(--aac-muted); font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; }
      .aac-panel .aac-appearance__options {
        display: inline-flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 2px;
        max-width: 100%;
        min-width: 0;
        padding: 3px;
        border: 1px solid var(--aac-border);
        border-radius: 999px;
        background: color-mix(in srgb, var(--aac-elevated) 88%, var(--aac-card));
      }
      .aac-panel .aac-appearance__btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        min-height: 32px;
        padding: 0 10px;
        border: 1px solid transparent;
        border-radius: 999px;
        background: transparent;
        color: var(--aac-muted);
        font: inherit;
        font-size: 12px;
        font-weight: 650;
        line-height: 1.2;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
      }
      .aac-panel .aac-appearance__btn .aac-icon { width: 15px; height: 15px; }
      .aac-panel .aac-appearance__btn:hover { color: var(--aac-text); background: color-mix(in srgb, var(--aac-accent-a) 10%, transparent); }
      .aac-panel .aac-appearance__btn.is-active {
        border-color: color-mix(in srgb, var(--aac-accent) 44%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-a) 16%, var(--aac-card));
        color: var(--aac-accent);
      }
      .aac-panel .aac-appearance__btn:focus-visible {
        outline: 3px solid var(--aac-focus);
        outline-offset: 2px;
      }
      .aac-panel .aac-pill-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
      .aac-panel .aac-schedule { display: inline-flex; max-width: 100%; min-width: 0; }
      .aac-panel .aac-schedule .aac-pill { max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
      .aac-panel .aac-pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        max-width: 100%;
        padding: 5px 10px;
        border: 1px solid var(--aac-border);
        border-radius: 999px;
        background: color-mix(in srgb, var(--aac-elevated) 72%, var(--aac-card));
        color: var(--aac-muted);
        font-size: 12px;
        font-weight: 600;
        line-height: 1.4;
        white-space: nowrap;
      }
      .aac-panel .aac-pill .aac-icon { width: 14px; height: 14px; }
      .aac-panel .aac-pill--accent {
        border-color: color-mix(in srgb, var(--aac-accent-b) 34%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-b) 9%, var(--aac-card));
        color: var(--aac-accent);
      }
      .aac-panel .aac-pill--warn {
        border-color: color-mix(in srgb, var(--aac-warning) 36%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-warning) 10%, var(--aac-card));
        color: var(--aac-warning);
      }
      .aac-panel .aac-pill--success {
        border-color: color-mix(in srgb, var(--aac-success) 36%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-success) 10%, var(--aac-card));
        color: var(--aac-success);
      }
      .aac-panel .aac-pill--neutral { color: var(--aac-muted); }
      .aac-panel .aac-pill__dot {
        flex: none;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: currentColor;
        box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 18%, transparent);
      }
      .aac-panel .aac-path {
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        gap: 4px 8px;
        min-width: 0;
        padding: 8px 10px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 80%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-code-bg) 72%, transparent);
        color: var(--aac-muted);
        font-size: 12px;
        line-height: 1.5;
      }
      .aac-panel .aac-path__label { flex: none; }
      .aac-panel .aac-path__value {
        min-width: 0;
        color: var(--aac-text);
        font-family: var(--aac-mono);
        font-size: 12px;
        overflow-wrap: anywhere;
        word-break: break-all;
      }

      .aac-panel .aac-stats { display: grid; gap: 10px; min-width: 0; }
      .aac-panel .aac-stats__grid {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: 12px;
        min-width: 0;
      }
      .aac-panel .aac-stat {
        display: grid;
        gap: 6px;
        min-width: 0;
        padding: 16px;
        border: 1px solid var(--aac-border);
        border-radius: 16px;
        background: var(--aac-card);
        box-shadow: inset 0 1px 0 var(--aac-inner-highlight), 0 16px 40px -32px var(--aac-shadow-color), 0 1px 2px var(--aac-soft-shadow);
      }
      .aac-panel .aac-stat__label {
        display: flex;
        align-items: center;
        gap: 6px;
        color: var(--aac-muted);
        font-size: 12px;
        font-weight: 600;
        line-height: 1.4;
        letter-spacing: 0.02em;
      }
      .aac-panel .aac-stat__label::before {
        content: "";
        flex: none;
        width: 5px;
        height: 5px;
        border-radius: 50%;
        background: var(--aac-accent);
      }
      .aac-panel .aac-stat__value {
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        gap: 4px;
        min-width: 0;
        color: var(--aac-text);
        font-family: var(--aac-mono);
        font-size: clamp(21px, 2.4vw, 28px);
        font-weight: 650;
        font-variant-numeric: tabular-nums;
        line-height: 1.15;
        letter-spacing: -0.03em;
        overflow-wrap: anywhere;
      }
      .aac-panel .aac-stat__unit {
        color: var(--aac-muted);
        font-family: inherit;
        font-size: 12px;
        font-weight: 500;
        letter-spacing: 0;
      }
      .aac-panel .aac-stat__hint { color: var(--aac-muted); font-size: 12px; line-height: 1.45; }
      .aac-panel .aac-stats__notice { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      .aac-panel .aac-stat--loading .aac-stat__value { color: var(--aac-muted); }

      .aac-panel .aac-dashboard {
        display: grid;
        grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr);
        gap: 16px;
        align-items: start;
        min-width: 0;
      }
      .aac-panel .aac-column { display: grid; gap: 16px; min-width: 0; align-content: start; }
      .aac-panel .aac-card {
        position: relative;
        display: grid;
        gap: 16px;
        min-width: 0;
        padding: 20px;
        border: 1px solid var(--aac-border);
        border-radius: 16px;
        background: var(--aac-card);
        box-shadow: inset 0 1px 0 var(--aac-inner-highlight), 0 18px 48px -36px var(--aac-shadow-color), 0 1px 2px var(--aac-soft-shadow);
      }
      .aac-panel .aac-section-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 10px 14px;
        min-width: 0;
      }
      .aac-panel .aac-section-heading { display: grid; gap: 4px; min-width: 0; flex: 1 1 180px; }
      .aac-panel .aac-card-title {
        color: var(--aac-text);
        font-size: 17px;
        font-weight: 700;
        line-height: 1.3;
        letter-spacing: -0.01em;
      }
      .aac-panel .aac-card-desc { color: var(--aac-muted); font-size: 12px; line-height: 1.65; }
      .aac-panel .aac-section-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; min-width: 0; }

      .aac-panel .aac-rule-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 12px;
        min-width: 0;
      }
      .aac-panel .aac-rule-group {
        display: grid;
        gap: 14px;
        align-content: start;
        min-width: 0;
        padding: 16px;
        border: 1px solid var(--aac-border);
        border-radius: 16px;
        background: color-mix(in srgb, var(--aac-elevated) 34%, var(--aac-card));
        box-shadow: inset 0 1px 0 var(--aac-inner-highlight);
      }
      .aac-panel .aac-rule-group__head { display: grid; gap: 4px; min-width: 0; }
      .aac-panel .aac-rule-group__title {
        display: flex;
        align-items: baseline;
        gap: 8px;
        color: var(--aac-text);
        font-size: 16px;
        font-weight: 680;
        line-height: 1.35;
      }
      .aac-panel .aac-rule-group__step { color: var(--aac-accent); font-family: var(--aac-mono); font-size: 11px; letter-spacing: 0.04em; }
      .aac-panel .aac-rule-group__desc { color: var(--aac-muted); font-size: 12px; line-height: 1.6; }
      .aac-panel .aac-switch-list { display: grid; gap: 8px; min-width: 0; }
      .aac-panel .aac-numbers {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
        gap: 14px 12px;
        align-items: start;
        min-width: 0;
      }
      .aac-panel .aac-note {
        display: flex;
        gap: 8px;
        align-items: flex-start;
        padding: 9px 10px;
        border-left: 2px solid var(--aac-accent);
        border-radius: 0 10px 10px 0;
        background: color-mix(in srgb, var(--aac-accent-b) 6%, transparent);
        color: var(--aac-muted);
        font-size: 12px;
        line-height: 1.6;
      }

      .aac-panel .aac-field { display: grid; gap: 7px; min-width: 0; }
      .aac-panel .aac-field__label {
        display: block;
        color: var(--aac-text);
        font-size: 13px;
        font-weight: 550;
        line-height: 1.55;
        overflow-wrap: anywhere;
      }
      .aac-panel .aac-field__hint { color: var(--aac-muted); font-size: 12px; line-height: 1.6; }
      .aac-panel .aac-number { display: grid; gap: 6px; min-width: 0; }
      .aac-panel .aac-number__control { display: flex; align-items: stretch; gap: 6px; min-width: 0; }

      .aac-panel input.aac-input, .aac-panel textarea.aac-textarea {
        display: block;
        width: 100%;
        min-width: 0;
        margin: 0;
        border: 1px solid var(--aac-border);
        border-radius: 12px;
        background: var(--aac-input-bg);
        color: var(--aac-text);
        font-family: inherit;
        font-size: 13px;
        line-height: 1.45;
        box-shadow: inset 0 1px 2px color-mix(in srgb, var(--aac-shadow-color) 30%, transparent);
        transition: border-color 0.16s ease, box-shadow 0.16s ease, background 0.16s ease;
        outline: none;
      }
      .aac-panel input.aac-input { height: 38px; padding: 0 11px; }
      .aac-panel textarea.aac-textarea {
        min-height: 94px;
        padding: 10px 12px;
        line-height: 1.65;
        resize: vertical;
      }
      .aac-panel input.aac-input::placeholder, .aac-panel textarea.aac-textarea::placeholder {
        color: var(--aac-muted);
        opacity: 1;
      }
      .aac-panel input.aac-input.aac-number__input {
        flex: 1 1 0;
        text-align: center;
        font-family: var(--aac-mono);
        font-size: 14px;
        font-variant-numeric: tabular-nums;
      }
      .aac-panel input.aac-input:disabled, .aac-panel textarea.aac-textarea:disabled {
        opacity: 0.52;
        cursor: not-allowed;
      }
      .aac-panel input.aac-input[type="number"]::-webkit-outer-spin-button,
      .aac-panel input.aac-input[type="number"]::-webkit-inner-spin-button {
        -webkit-appearance: none;
        margin: 0;
      }
      .aac-panel input.aac-input[type="number"] { -moz-appearance: textfield; appearance: textfield; }
      .aac-panel input.aac-input:not(:disabled):hover, .aac-panel textarea.aac-textarea:not(:disabled):hover {
        border-color: color-mix(in srgb, var(--aac-accent) 44%, var(--aac-border));
      }
      .aac-panel input.aac-input:focus, .aac-panel textarea.aac-textarea:focus {
        border-color: var(--aac-accent);
        outline: 3px solid var(--aac-focus);
        outline-offset: 2px;
        box-shadow: 0 0 0 6px color-mix(in srgb, var(--aac-focus) 16%, transparent);
      }

      .aac-panel button.aac-step {
        display: inline-grid;
        place-items: center;
        flex: none;
        width: 36px;
        min-width: 36px;
        height: 38px;
        margin: 0;
        padding: 0;
        border: 1px solid var(--aac-border-strong);
        border-radius: 12px;
        background: var(--aac-elevated);
        color: var(--aac-text);
        font-family: inherit;
        font-size: 18px;
        font-weight: 600;
        line-height: 1;
        cursor: pointer;
        appearance: none;
        transition: background 0.16s ease, border-color 0.16s ease, color 0.16s ease, transform 0.12s ease;
      }
      .aac-panel button.aac-step:hover:not(:disabled) {
        border-color: var(--aac-accent);
        background: color-mix(in srgb, var(--aac-accent-b) 12%, var(--aac-elevated));
        color: var(--aac-accent);
      }
      .aac-panel button.aac-step:active:not(:disabled) { transform: scale(0.95); }
      .aac-panel button.aac-step:disabled { opacity: 0.45; cursor: not-allowed; }

      .aac-panel .aac-toggle {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 10px 12px;
        min-width: 0;
        padding: 10px 12px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 38%, transparent);
        transition: border-color 0.16s ease, background 0.16s ease;
      }
      .aac-panel .aac-toggle:hover {
        border-color: color-mix(in srgb, var(--aac-accent) 38%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-b) 5%, var(--aac-elevated));
      }
      .aac-panel .aac-toggle__text { flex: 1 1 190px; min-width: 0; }
      .aac-panel .aac-toggle__control { display: flex; align-items: center; gap: 8px; flex: none; }
      .aac-panel .aac-switch-state {
        min-width: 20px;
        color: var(--aac-muted);
        font-family: var(--aac-mono);
        font-size: 11px;
        line-height: 1;
        text-align: right;
        transition: color 0.16s ease;
      }
      .aac-panel .aac-switch-state.is-on { color: var(--aac-accent); }
      .aac-panel input.aac-switch {
        position: relative;
        display: inline-block;
        flex: none;
        width: 42px;
        height: 24px;
        margin: 0;
        padding: 0;
        border: 1px solid var(--aac-border-strong);
        border-radius: 999px;
        background: var(--aac-elevated);
        box-shadow: none;
        cursor: pointer;
        appearance: none;
        -webkit-appearance: none;
        vertical-align: middle;
        transition: background 0.2s ease, border-color 0.2s ease;
      }
      .aac-panel input.aac-switch::after {
        content: "";
        position: absolute;
        top: 3px;
        left: 3px;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        background: var(--aac-muted);
        transition: transform 0.2s cubic-bezier(0.2, 0.7, 0.2, 1), background 0.2s ease;
      }
      .aac-panel input.aac-switch:checked {
        border-color: transparent;
        background: linear-gradient(135deg, var(--aac-accent-a), var(--aac-accent-b));
      }
      .aac-panel input.aac-switch:checked::after {
        transform: translateX(18px);
        background: var(--aac-button-ink);
      }
      .aac-panel input.aac-switch.aac-switch--warn:checked { background: var(--aac-warning); }
      .aac-panel input.aac-switch.aac-switch--warn:checked::after { background: var(--aac-warning-ink); }
      .aac-panel input.aac-switch.aac-switch--danger:checked { background: var(--aac-danger); }
      .aac-panel input.aac-switch.aac-switch--danger:checked::after { background: var(--aac-danger-ink); }
      .aac-panel input.aac-switch:disabled { opacity: 0.48; cursor: not-allowed; }
      .aac-panel input.aac-switch:focus { outline: none; }

      .aac-panel input.aac-checkbox {
        position: relative;
        display: inline-grid;
        place-content: center;
        flex: none;
        width: 18px;
        height: 18px;
        margin: 2px 0 0;
        padding: 0;
        border: 1px solid var(--aac-border-strong);
        border-radius: 6px;
        background: var(--aac-input-bg);
        box-shadow: none;
        cursor: pointer;
        appearance: none;
        -webkit-appearance: none;
        transition: background 0.16s ease, border-color 0.16s ease;
      }
      .aac-panel input.aac-checkbox::after {
        content: "";
        width: 9px;
        height: 5px;
        border-left: 2px solid var(--aac-button-ink);
        border-bottom: 2px solid var(--aac-button-ink);
        transform: translateY(-1px) rotate(-45deg) scale(0);
        transition: transform 0.14s ease;
      }
      .aac-panel input.aac-checkbox:checked {
        border-color: transparent;
        background: var(--aac-accent);
      }
      .aac-panel input.aac-checkbox:checked::after { transform: translateY(-1px) rotate(-45deg) scale(1); }

      .aac-panel button.aac-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        flex-shrink: 0;
        min-height: 38px;
        max-width: 100%;
        margin: 0;
        padding: 8px 14px;
        border: 1px solid transparent;
        border-radius: 12px;
        background: transparent;
        color: var(--aac-text);
        font-family: inherit;
        font-size: 13px;
        font-weight: 650;
        line-height: 1.25;
        letter-spacing: 0;
        white-space: nowrap;
        cursor: pointer;
        appearance: none;
        box-shadow: none;
        text-decoration: none;
        transition: transform 0.15s ease, background 0.16s ease, border-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease, opacity 0.16s ease, filter 0.16s ease;
      }
      .aac-panel button.aac-btn:hover:not(:disabled) { transform: translateY(-1px); }
      .aac-panel button.aac-btn:active:not(:disabled) { transform: translateY(0) scale(0.985); }
      .aac-panel button.aac-btn:disabled { opacity: 0.48; cursor: not-allowed; transform: none; box-shadow: none; filter: none; }
      .aac-panel button.aac-btn--primary {
        border-color: transparent;
        background: linear-gradient(135deg, var(--aac-accent-a), var(--aac-accent-b));
        color: var(--aac-button-ink);
        box-shadow: 0 12px 26px -15px color-mix(in srgb, var(--aac-accent-b) 70%, transparent), inset 0 1px 0 var(--aac-inner-highlight);
      }
      .aac-panel button.aac-btn--primary:hover:not(:disabled) { filter: brightness(1.05); box-shadow: 0 14px 30px -15px color-mix(in srgb, var(--aac-accent-b) 78%, transparent), inset 0 1px 0 var(--aac-inner-highlight); }
      .aac-panel button.aac-btn--secondary {
        border-color: color-mix(in srgb, var(--aac-accent-b) 38%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-b) 8%, var(--aac-card));
        color: var(--aac-accent);
      }
      .aac-panel button.aac-btn--secondary:hover:not(:disabled) {
        border-color: var(--aac-accent);
        background: color-mix(in srgb, var(--aac-accent-b) 13%, var(--aac-card));
      }
      .aac-panel button.aac-btn--ghost {
        border-color: var(--aac-border);
        background: color-mix(in srgb, var(--aac-elevated) 42%, transparent);
        color: var(--aac-text);
      }
      .aac-panel button.aac-btn--ghost:hover:not(:disabled) {
        border-color: var(--aac-border-strong);
        background: color-mix(in srgb, var(--aac-elevated) 78%, transparent);
      }
      .aac-panel button.aac-btn--warning {
        border-color: color-mix(in srgb, var(--aac-warning) 44%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-warning) 11%, var(--aac-card));
        color: var(--aac-warning);
      }
      .aac-panel button.aac-btn--warning:hover:not(:disabled) {
        border-color: var(--aac-warning);
        background: color-mix(in srgb, var(--aac-warning) 17%, var(--aac-card));
      }
      .aac-panel button.aac-btn--danger {
        border-color: color-mix(in srgb, var(--aac-danger) 44%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-danger) 11%, var(--aac-card));
        color: var(--aac-danger);
      }
      .aac-panel button.aac-btn--danger:hover:not(:disabled) {
        border-color: var(--aac-danger);
        background: color-mix(in srgb, var(--aac-danger) 17%, var(--aac-card));
      }
      .aac-panel button.aac-btn--danger-strong {
        border-color: transparent;
        background: var(--aac-danger);
        color: var(--aac-danger-ink);
      }
      .aac-panel button.aac-btn--danger-strong:hover:not(:disabled) {
        background: color-mix(in srgb, var(--aac-danger) 86%, var(--aac-card));
      }

      .aac-panel .aac-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
      .aac-panel .aac-sort { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
      .aac-panel .aac-sort__label { color: var(--aac-muted); font-size: 11px; font-weight: 700; letter-spacing: 0.08em; white-space: nowrap; }
      .aac-panel .aac-action-group {
        display: grid;
        gap: 10px;
        min-width: 0;
        padding: 14px;
        border: 1px solid var(--aac-border);
        border-radius: 16px;
        background: color-mix(in srgb, var(--aac-elevated) 26%, var(--aac-card));
      }
      .aac-panel .aac-action-group__head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 10px; }
      .aac-panel .aac-action-group__title { color: var(--aac-text); font-size: 13px; font-weight: 650; line-height: 1.4; }
      .aac-panel .aac-notes { display: grid; gap: 6px; min-width: 0; }
      .aac-panel .aac-dirty-note {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 9px 11px;
        border: 1px solid color-mix(in srgb, var(--aac-warning) 34%, var(--aac-border));
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-warning) 8%, var(--aac-card));
        color: var(--aac-text);
        font-size: 12px;
        line-height: 1.6;
      }
      .aac-panel .aac-dirty-note .aac-icon { width: 16px; height: 16px; margin-top: 2px; color: var(--aac-warning); }
      .aac-panel .aac-hint { color: var(--aac-muted); font-size: 12px; line-height: 1.65; overflow-wrap: anywhere; }
      .aac-panel .aac-hint--accent { color: var(--aac-accent); }
      .aac-panel .aac-empty {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 12px;
        border: 1px dashed color-mix(in srgb, var(--aac-border-strong) 76%, transparent);
        border-radius: 12px;
        color: var(--aac-muted);
        font-size: 12px;
        line-height: 1.6;
      }

      .aac-panel .aac-callout {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        gap: 9px;
        align-items: start;
        min-width: 0;
        padding: 10px 12px;
        border: 1px solid var(--aac-border);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 55%, var(--aac-card));
        color: var(--aac-text);
        font-size: 13px;
        line-height: 1.6;
        box-shadow: inset 0 1px 0 var(--aac-inner-highlight);
      }
      .aac-panel .aac-callout__icon {
        display: grid;
        place-items: center;
        width: 24px;
        height: 24px;
        border-radius: 8px;
        background: color-mix(in srgb, var(--aac-elevated) 80%, transparent);
        color: var(--aac-accent);
      }
      .aac-panel .aac-callout__icon .aac-icon { width: 15px; height: 15px; }
      .aac-panel .aac-callout__body { display: grid; gap: 5px; min-width: 0; overflow-wrap: anywhere; }
      .aac-panel .aac-callout__title { color: var(--aac-text); font-weight: 650; }
      .aac-panel .aac-callout__actions { display: flex; flex-wrap: wrap; gap: 8px; }
      .aac-panel .aac-callout--info {
        border-color: color-mix(in srgb, var(--aac-accent-b) 28%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-b) 6%, var(--aac-card));
      }
      .aac-panel .aac-callout--info .aac-callout__icon { color: var(--aac-accent); background: color-mix(in srgb, var(--aac-accent-b) 13%, transparent); }
      .aac-panel .aac-callout--ok {
        border-color: color-mix(in srgb, var(--aac-success) 32%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-success) 7%, var(--aac-card));
      }
      .aac-panel .aac-callout--ok .aac-callout__icon { color: var(--aac-success); background: color-mix(in srgb, var(--aac-success) 13%, transparent); }
      .aac-panel .aac-callout--warn {
        border-color: color-mix(in srgb, var(--aac-warning) 36%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-warning) 7%, var(--aac-card));
      }
      .aac-panel .aac-callout--warn .aac-callout__icon { color: var(--aac-warning); background: color-mix(in srgb, var(--aac-warning) 13%, transparent); }
      .aac-panel .aac-callout--error, .aac-panel .aac-callout--danger {
        border-color: color-mix(in srgb, var(--aac-danger) 38%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-danger) 7%, var(--aac-card));
      }
      .aac-panel .aac-callout--error .aac-callout__icon, .aac-panel .aac-callout--danger .aac-callout__icon {
        color: var(--aac-danger);
        background: color-mix(in srgb, var(--aac-danger) 13%, transparent);
      }
      .aac-panel .aac-callout--danger { border-width: 2px; font-weight: 650; }
      .aac-panel .aac-callout--danger .aac-callout__body { color: var(--aac-danger); }
      .aac-panel .aac-status-region { display: grid; min-width: 0; }
      .aac-panel .aac-status-region:empty { display: none; }
      .aac-panel .aac-status { animation: aac-fade 0.24s ease both; }
      .aac-panel .aac-text-danger { color: var(--aac-danger); font-size: 12px; line-height: 1.6; font-weight: 600; }
      .aac-panel .aac-text-warning { color: var(--aac-warning); font-size: 12px; line-height: 1.6; }

      .aac-panel .aac-list { display: grid; gap: 8px; min-width: 0; }
      .aac-panel .aac-list-row {
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        gap: 4px 8px;
        min-width: 0;
        padding: 10px 12px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 34%, transparent);
        color: var(--aac-muted);
        font-size: 12px;
        line-height: 1.6;
        overflow-wrap: anywhere;
      }
      .aac-panel .aac-list-row strong { color: var(--aac-text); font-weight: 600; }
      .aac-panel .aac-list-number {
        color: var(--aac-text);
        font-family: var(--aac-mono);
        font-variant-numeric: tabular-nums;
      }
      .aac-panel .aac-result-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; color: var(--aac-muted); font-size: 12px; }
      .aac-panel .aac-result__body { display: grid; gap: 10px; min-width: 0; }
      .aac-panel .aac-result-meta .aac-icon { width: 14px; height: 14px; }
      .aac-panel .aac-result-outcome { margin: 0; color: var(--aac-text); font-size: 16px; font-weight: 650; line-height: 1.6; letter-spacing: 0.01em; }
      .aac-panel .aac-result-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; min-width: 0; }
      .aac-panel .aac-result-grid--single { grid-template-columns: minmax(0, 1fr); }
      .aac-panel .aac-result-grid .aac-stat { padding: 11px 12px; border-radius: 12px; background: color-mix(in srgb, var(--aac-elevated) 38%, var(--aac-card)); box-shadow: none; }
      .aac-panel .aac-result-grid .aac-stat__label { font-size: 11px; }
      .aac-panel .aac-result-grid .aac-stat__label::before { display: none; }
      .aac-panel .aac-result-grid .aac-stat__value { font-size: 19px; }
      .aac-panel .aac-tag-row { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
      .aac-panel .aac-tag {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        max-width: 100%;
        padding: 3px 8px;
        border: 1px solid color-mix(in srgb, var(--aac-border-strong) 70%, var(--aac-border));
        border-radius: 999px;
        background: color-mix(in srgb, var(--aac-elevated) 54%, transparent);
        color: var(--aac-muted);
        font-size: 11px;
        font-weight: 600;
        line-height: 1.45;
        overflow-wrap: anywhere;
      }
      .aac-panel .aac-tag--accent {
        border-color: color-mix(in srgb, var(--aac-accent-b) 30%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-accent-b) 7%, transparent);
        color: var(--aac-accent);
      }
      .aac-panel .aac-tag--warn {
        border-color: color-mix(in srgb, var(--aac-warning) 32%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-warning) 8%, transparent);
        color: var(--aac-warning);
      }

      .aac-panel .aac-candidate {
        display: flex;
        align-items: flex-start;
        gap: 10px;
        min-width: 0;
        padding: 10px 12px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 34%, transparent);
        color: var(--aac-text);
        font-size: 13px;
        line-height: 1.55;
        cursor: pointer;
        transition: border-color 0.16s ease, background 0.16s ease;
      }
      .aac-panel .aac-candidate:hover { border-color: color-mix(in srgb, var(--aac-accent) 42%, var(--aac-border)); background: color-mix(in srgb, var(--aac-accent-b) 5%, var(--aac-elevated)); }
      .aac-panel .aac-candidate.is-picked { border-color: color-mix(in srgb, var(--aac-accent) 58%, var(--aac-border)); background: color-mix(in srgb, var(--aac-accent-b) 8%, var(--aac-card)); }
      .aac-panel .aac-candidate__text { min-width: 0; overflow-wrap: anywhere; }

      .aac-panel .aac-log { display: grid; gap: 6px; min-width: 0; }
      .aac-panel .aac-log__label { color: var(--aac-muted); font-size: 11px; font-weight: 700; letter-spacing: 0.08em; }
      .aac-panel .aac-log__pre {
        max-height: 200px;
        margin: 0;
        padding: 11px 12px;
        overflow: auto;
        border: 1px solid var(--aac-border);
        border-radius: 12px;
        background: var(--aac-code-bg);
        color: var(--aac-text);
        font-family: var(--aac-mono);
        font-size: 12px;
        line-height: 1.65;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      .aac-panel .aac-details {
        display: grid;
        gap: 6px;
        max-height: 240px;
        overflow: auto;
        min-width: 0;
      }
      .aac-panel .aac-detail-row {
        padding: 7px 9px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 72%, transparent);
        border-radius: 10px;
        color: var(--aac-muted);
        font-size: 12px;
        line-height: 1.6;
        overflow-wrap: anywhere;
      }

      .aac-panel .aac-trash-list { display: grid; gap: 8px; min-width: 0; }
      .aac-panel .aac-trash-item {
        display: grid;
        gap: 10px;
        min-width: 0;
        padding: 12px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 28%, transparent);
      }
      .aac-panel .aac-trash-item__main { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 10px; min-width: 0; }
      .aac-panel .aac-trash-item__copy { display: grid; gap: 5px; flex: 1 1 190px; min-width: 0; }
      .aac-panel .aac-trash-item__title { color: var(--aac-text); font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; word-break: break-word; }
      .aac-panel .aac-trash-item__actions { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; }
      .aac-panel .aac-health {
        display: grid;
        gap: 14px;
      }
      .aac-panel .aac-health__list { display: flex; flex-wrap: wrap; gap: 6px; }

      .aac-panel .aac-icon { display: block; flex: none; width: 18px; height: 18px; }
      .aac-panel .aac-spinner {
        flex: none;
        width: 16px;
        height: 16px;
        border: 2px solid color-mix(in srgb, var(--aac-accent) 22%, transparent);
        border-top-color: var(--aac-accent);
        border-radius: 50%;
        animation: aac-spin 0.8s linear infinite;
      }
      .aac-panel .aac-loading { display: flex; align-items: center; gap: 10px; color: var(--aac-muted); }
      .aac-panel.aac-panel--standalone { padding-top: 8px; }

      /* 工作区规则：行卡片 + 开关 + 五个覆盖输入，全宽自适应、窄屏自动换行。 */
      .aac-panel .aac-ws-rule-list { display: grid; gap: 10px; min-width: 0; }
      .aac-panel .aac-ws-rule-group { display: grid; gap: 8px; min-width: 0; margin-top: 4px; }
      .aac-panel .aac-ws-rule-group__title { color: var(--aac-muted); font-size: 11px; font-weight: 700; letter-spacing: 0.06em; line-height: 1.5; }
      .aac-panel .aac-ws-rule {
        display: grid;
        gap: 10px;
        min-width: 0;
        padding: 12px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 34%, transparent);
      }
      .aac-panel .aac-ws-rule.is-set { border-color: color-mix(in srgb, var(--aac-accent) 40%, var(--aac-border)); }
      .aac-panel .aac-ws-rule__head { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; min-width: 0; }
      .aac-panel .aac-ws-rule__copy { display: grid; gap: 3px; flex: 1 1 190px; min-width: 0; }
      .aac-panel .aac-ws-rule__title { color: var(--aac-text); font-size: 13px; font-weight: 650; line-height: 1.5; overflow-wrap: anywhere; word-break: break-word; }
      .aac-panel .aac-ws-rule__path { color: var(--aac-muted); font-family: var(--aac-mono); font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; word-break: break-word; }
      .aac-panel .aac-ws-rule__meta { color: var(--aac-muted); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
      .aac-panel .aac-ws-rule__switch { display: flex; align-items: center; gap: 8px; flex: none; min-width: 0; cursor: pointer; }
      .aac-panel .aac-ws-rule__switch-label { color: var(--aac-muted); font-size: 12px; font-weight: 600; line-height: 1.5; white-space: nowrap; }
      .aac-panel .aac-ws-rule__switch-label.is-on { color: var(--aac-danger); }
      .aac-panel .aac-ws-rule__grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(128px, 1fr)); gap: 8px 10px; min-width: 0; }
      .aac-panel .aac-ws-rule__field { display: grid; gap: 4px; min-width: 0; }
      .aac-panel .aac-ws-rule__field-label { color: var(--aac-muted); font-size: 11px; font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; }
      .aac-panel input.aac-input.aac-ws-rule__input { width: 100%; height: 34px; padding: 0 9px; font-size: 12px; }
      .aac-panel .aac-ws-rule__foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
      .aac-panel .aac-ws-rule__foot .aac-hint { flex: 1 1 180px; min-width: 0; }
      .aac-panel .aac-ws-rule-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; min-width: 0; }
      .aac-panel .aac-ws-rule-actions .aac-btn { flex: none; }

      /* 未来 7 天清理预测：纯 CSS 柱，点击某天展开明细。 */
      .aac-panel .aac-forecast__days { display: grid; gap: 8px; min-width: 0; }
      .aac-panel .aac-forecast__day { display: grid; gap: 6px; min-width: 0; }
      .aac-panel .aac-forecast__day-btn {
        display: grid;
        gap: 7px;
        width: 100%;
        min-width: 0;
        padding: 8px 10px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 10px;
        background: color-mix(in srgb, var(--aac-elevated) 30%, transparent);
        color: var(--aac-text);
        font: inherit;
        text-align: left;
      }
      .aac-panel button.aac-forecast__day-btn { cursor: pointer; }
      .aac-panel button.aac-forecast__day-btn:hover { border-color: color-mix(in srgb, var(--aac-accent) 42%, var(--aac-border)); background: color-mix(in srgb, var(--aac-accent-b) 6%, var(--aac-elevated)); }
      .aac-panel button.aac-forecast__day-btn:focus-visible { outline: 3px solid var(--aac-focus); outline-offset: 2px; }
      .aac-panel .aac-forecast__day.is-open .aac-forecast__day-btn { border-color: color-mix(in srgb, var(--aac-accent) 52%, var(--aac-border)); }
      .aac-panel .aac-forecast__day-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; min-width: 0; }
      .aac-panel .aac-forecast__label { color: var(--aac-text); font-size: 12px; font-weight: 650; line-height: 1.5; min-width: 2.5em; }
      .aac-panel .aac-forecast__count { color: var(--aac-muted); font-size: 12px; line-height: 1.5; }
      .aac-panel .aac-forecast__bytes { color: var(--aac-accent); font-family: var(--aac-mono); font-size: 12px; line-height: 1.5; margin-left: auto; font-variant-numeric: tabular-nums; }
      .aac-panel .aac-forecast__track { display: block; height: 8px; border-radius: 999px; background: color-mix(in srgb, var(--aac-border) 55%, transparent); overflow: hidden; }
      .aac-panel .aac-forecast__fill { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--aac-accent-a), var(--aac-accent-b)); transition: width 0.25s ease; }
      .aac-panel .aac-forecast__day.is-empty .aac-forecast__fill { background: color-mix(in srgb, var(--aac-muted) 45%, transparent); }
      .aac-panel .aac-forecast__items {
        display: grid;
        gap: 6px;
        margin: 0 0 2px 10px;
        padding: 8px 10px;
        border-left: 2px solid color-mix(in srgb, var(--aac-accent) 55%, var(--aac-border));
        border-radius: 0 10px 10px 0;
        background: color-mix(in srgb, var(--aac-code-bg) 55%, transparent);
        min-width: 0;
      }
      .aac-panel .aac-forecast__item { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; min-width: 0; color: var(--aac-muted); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
      .aac-panel .aac-forecast__reason { color: var(--aac-text); font-weight: 600; }
      .aac-panel .aac-forecast__where { flex: 1 1 120px; min-width: 0; font-family: var(--aac-mono); font-size: 11px; overflow-wrap: anywhere; word-break: break-word; }
      .aac-panel .aac-forecast__item .aac-forecast__size { margin-left: auto; color: var(--aac-muted); font-family: var(--aac-mono); font-size: 11px; font-variant-numeric: tabular-nums; }

      /* 占用与趋势：总量、内联 SVG 折线、工作区排行条。 */
      .aac-panel .aac-trend__body { display: grid; gap: 14px; min-width: 0; }
      .aac-panel .aac-trend__total { display: grid; gap: 2px; min-width: 0; }
      .aac-panel .aac-trend__total-label { color: var(--aac-muted); font-size: 11px; font-weight: 700; letter-spacing: 0.08em; line-height: 1.5; }
      .aac-panel .aac-trend__total-value { color: var(--aac-text); font-size: 24px; font-weight: 700; line-height: 1.25; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
      .aac-panel .aac-trend__total-hint { color: var(--aac-muted); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
      .aac-panel .aac-trend__chart-wrap {
        display: grid;
        gap: 6px;
        min-width: 0;
        padding: 10px 10px 8px;
        border: 1px solid color-mix(in srgb, var(--aac-border) 82%, transparent);
        border-radius: 12px;
        background: color-mix(in srgb, var(--aac-elevated) 30%, transparent);
      }
      .aac-panel .aac-trend__chart { display: block; width: 100%; height: 88px; overflow: visible; }
      .aac-panel .aac-trend__line { fill: none; stroke: var(--aac-accent); stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
      .aac-panel .aac-trend__gap-line { stroke: color-mix(in srgb, var(--aac-border) 65%, transparent); stroke-width: 1; vector-effect: non-scaling-stroke; }
      .aac-panel .aac-trend__dot { fill: var(--aac-accent); }
      .aac-panel .aac-trend__axis { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 10px; color: var(--aac-muted); font-size: 11px; line-height: 1.5; min-width: 0; overflow-wrap: anywhere; }
      .aac-panel .aac-trend__need-more { color: var(--aac-muted); font-size: 11px; line-height: 1.55; padding-top: 2px; }
      .aac-panel .aac-rank { display: grid; gap: 10px; min-width: 0; }
      .aac-panel .aac-rank__title-row { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; min-width: 0; }
      .aac-panel .aac-rank__heading { color: var(--aac-muted); font-size: 11px; font-weight: 700; letter-spacing: 0.08em; line-height: 1.5; }
      .aac-panel .aac-rank__row { display: grid; gap: 5px; min-width: 0; }
      .aac-panel .aac-rank__head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 8px; min-width: 0; }
      .aac-panel .aac-rank__name { color: var(--aac-text); font-size: 12px; font-weight: 650; line-height: 1.5; flex: 1 1 120px; min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
      .aac-panel .aac-rank__size { color: var(--aac-accent); font-family: var(--aac-mono); font-size: 12px; line-height: 1.5; font-variant-numeric: tabular-nums; }
      .aac-panel .aac-rank__pct { color: var(--aac-muted); font-family: var(--aac-mono); font-size: 11px; line-height: 1.5; font-variant-numeric: tabular-nums; }
      .aac-panel .aac-rank__track { height: 6px; border-radius: 999px; background: color-mix(in srgb, var(--aac-border) 50%, transparent); overflow: hidden; }
      .aac-panel .aac-rank__fill { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--aac-accent-a), var(--aac-accent-b)); }
      .aac-panel .aac-rank__meta { display: flex; flex-wrap: wrap; gap: 2px 10px; color: var(--aac-muted); font-size: 11px; line-height: 1.55; min-width: 0; overflow-wrap: anywhere; }

      /* 分区配色：功能区各有一种语义色，只染边线、图标底、标题与进度条；正文仍用高对比文字色。 */
      .aac-panel .aac-card[data-tone] {
        border-color: color-mix(in srgb, var(--aac-tone) 24%, var(--aac-border));
        background-image: linear-gradient(135deg, color-mix(in srgb, var(--aac-tone) 5%, transparent), transparent 44%);
        background-color: var(--aac-card);
      }
      .aac-panel .aac-card[data-tone]::before {
        content: "";
        position: absolute;
        left: -1px;
        top: 22px;
        bottom: 22px;
        width: 3px;
        border-radius: 0 3px 3px 0;
        background: linear-gradient(180deg, var(--aac-tone), var(--aac-tone-b));
        pointer-events: none;
      }
      .aac-panel [data-tone] .aac-kicker { color: var(--aac-tone); }
      .aac-panel .aac-stat[data-tone] {
        border-color: color-mix(in srgb, var(--aac-tone) 26%, var(--aac-border));
        background-color: var(--aac-card);
        background-image: linear-gradient(145deg, color-mix(in srgb, var(--aac-tone) 6%, transparent), transparent 64%);
      }
      .aac-panel .aac-stat[data-tone] .aac-stat__label { color: var(--aac-tone); }
      .aac-panel .aac-stat[data-tone] .aac-stat__label::before {
        background: var(--aac-tone);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--aac-tone) 16%, transparent);
      }
      .aac-panel .aac-rule-group[data-tone] {
        border-color: color-mix(in srgb, var(--aac-tone) 24%, var(--aac-border));
        background: linear-gradient(155deg, color-mix(in srgb, var(--aac-tone) 6%, var(--aac-elevated)), color-mix(in srgb, var(--aac-elevated) 30%, var(--aac-card)));
      }
      .aac-panel .aac-rule-group[data-tone] .aac-rule-group__step { color: var(--aac-tone); }
      .aac-panel .aac-rule-group[data-tone] .aac-note {
        border-left: 3px solid var(--aac-tone);
        background: color-mix(in srgb, var(--aac-tone) 6%, transparent);
      }
      .aac-panel [data-tone] .aac-ws-rule.is-set {
        border-color: color-mix(in srgb, var(--aac-tone) 42%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-tone) 6%, var(--aac-elevated));
      }
      .aac-panel [data-tone] .aac-candidate.is-picked {
        border-color: color-mix(in srgb, var(--aac-tone) 52%, var(--aac-border));
        background: color-mix(in srgb, var(--aac-tone) 7%, var(--aac-card));
        box-shadow: inset 3px 0 0 var(--aac-tone);
      }
      .aac-panel [data-tone] .aac-forecast__bytes { color: var(--aac-tone); }
      .aac-panel [data-tone] .aac-forecast__fill { background: linear-gradient(90deg, var(--aac-tone), var(--aac-tone-b)); }
      .aac-panel [data-tone] .aac-forecast__items { border-left-color: color-mix(in srgb, var(--aac-tone) 58%, var(--aac-border)); }
      .aac-panel [data-tone] .aac-trend__line { stroke: var(--aac-tone); }
      .aac-panel [data-tone] .aac-trend__dot { fill: var(--aac-tone); }
      .aac-panel [data-tone] .aac-rank__fill { background: linear-gradient(90deg, var(--aac-tone), var(--aac-tone-b)); }
      .aac-panel [data-tone] .aac-rank__size { color: var(--aac-tone); }

      .aac-panel button.aac-btn:focus-visible,
      .aac-panel button.aac-step:focus-visible,
      .aac-panel input.aac-switch:focus-visible,
      .aac-panel input.aac-checkbox:focus-visible {
        outline: 3px solid var(--aac-focus);
        outline-offset: 2px;
        box-shadow: 0 0 0 6px color-mix(in srgb, var(--aac-focus) 18%, transparent);
      }
      .aac-panel input.aac-input:focus-visible,
      .aac-panel textarea.aac-textarea:focus-visible {
        outline: 3px solid var(--aac-focus);
        outline-offset: 2px;
      }
      .aac-panel a:focus-visible { outline: 3px solid var(--aac-focus); outline-offset: 2px; }

      @keyframes aac-fade {
        from { opacity: 0; transform: translateY(-4px); }
        to { opacity: 1; transform: none; }
      }
      @keyframes aac-spin { to { transform: rotate(360deg); } }

      /* 面板嵌在宿主设置弹窗里，宽度远小于 viewport，必须按自身容器宽度响应。 */
      @container aac (max-width: 900px) {
        .aac-panel .aac-dashboard { grid-template-columns: minmax(0, 1fr); }
      }
      @container aac (max-width: 680px) {
        .aac-panel .aac-rule-grid { grid-template-columns: minmax(0, 1fr); }
        .aac-panel .aac-stats__grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .aac-panel .aac-hero { padding: 20px; border-radius: 20px; }
        .aac-panel .aac-card { padding: 18px; }
      }
      @container aac (max-width: 480px) {
        .aac-panel .aac-stats__grid { grid-template-columns: minmax(0, 1fr); }
        .aac-panel .aac-numbers { grid-template-columns: minmax(0, 1fr); }
        .aac-panel .aac-result-grid { grid-template-columns: minmax(0, 1fr); }
        .aac-panel .aac-card, .aac-panel .aac-rule-group, .aac-panel .aac-action-group { padding: 14px; }
        .aac-panel .aac-actions .aac-btn, .aac-panel .aac-trash-item__actions .aac-btn { flex: 1 1 auto; }
        .aac-panel .aac-ws-rule { padding: 10px; }
        .aac-panel .aac-ws-rule__grid { grid-template-columns: repeat(auto-fit, minmax(112px, 1fr)); }
        .aac-panel .aac-ws-rule-actions .aac-btn { flex: 1 1 auto; }
        .aac-panel .aac-rank__name { flex-basis: 100%; }
        .aac-panel .aac-forecast__items { margin-left: 4px; padding: 8px; }
      }
      @media (prefers-reduced-motion: reduce) {
        .aac-panel *, .aac-panel *::before, .aac-panel *::after {
          animation: none !important;
          transition: none !important;
          scroll-behavior: auto !important;
        }
      }
    `
