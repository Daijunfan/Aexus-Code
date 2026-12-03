//! `WKUserScript` DocumentStart bootstrap & live VS Code CSS theme variable generator.
//!
//! Maps `aexus_design::ThemeTokens` and official VS Code Dark Modern / Light Modern
//! color registries to 760+ `--vscode-*` CSS custom properties, injects VS Code's
//! zero-specificity `:where(...)` base WebView stylesheet (`#aexus-vscode-base`),
//! recursively synchronizes same-origin `<iframe>` subframes via `MutationObserver`,
//! and provides a single-call `window.acquireVsCodeApi()` host bridge.

use std::collections::BTreeMap;

use aexus_contract::ThemeKind;
use aexus_design::{ColorRgba, ThemeTokens};

/// Returns `(body_class, data_vscode_theme_kind)` for a given `ThemeKind`.
#[inline]
pub fn theme_class_and_kind(kind: ThemeKind) -> (&'static str, &'static str) {
    match kind {
        ThemeKind::Dark => ("vscode-dark", "vscode-dark"),
        ThemeKind::Light => ("vscode-light", "vscode-light"),
    }
}

/// Complete official VS Code Dark Modern & Light Modern CSS variable registry
/// `(css_var_name, dark_modern_value, light_modern_value)`, covering 100% of the
/// 689 valid `--vscode-*` variables referenced across installed Agent extensions
/// plus full VS Code workbench, chat, inlineChat, editor, diff, symbolIcon, debug,
/// charts, notebook, settings, and 16-color ANSI terminal tokens.
const OFFICIAL_VSCODE_CSS_VARS: &[(&str, &str, &str)] = &[
    ("--vscode-actionBar-toggledBackground", "#383A49", "#DDDDDD"),
    ("--vscode-activityBar-activeBorder", "#0078D4", "#005FB8"),
    ("--vscode-activityBar-background", "#181818", "#F8F8F8"),
    ("--vscode-activityBar-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-activityBar-dropBorder", "#D7D7D7", "#1F1F1F"),
    ("--vscode-activityBar-foreground", "#D7D7D7", "#1F1F1F"),
    ("--vscode-activityBar-inactiveForeground", "#868686", "#616161"),
    ("--vscode-activityBarBadge-background", "#0078D4", "#005FB8"),
    ("--vscode-activityBarBadge-foreground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-activityBarTop-activeBorder", "#E7E7E7", "#424242"),
    ("--vscode-activityBarTop-dropBorder", "#E7E7E7", "#424242"),
    ("--vscode-activityBarTop-foreground", "#E7E7E7", "#424242"),
    ("--vscode-activityBarTop-inactiveForeground", "rgba(231, 231, 231, 0.60)", "rgba(66, 66, 66, 0.75)"),
    ("--vscode-activityErrorBadge-background", "#F14C4C", "#E51400"),
    ("--vscode-activityErrorBadge-foreground", "#000000", "#FFFFFF"),
    ("--vscode-activityWarningBadge-background", "#CCA700", "#BF8803"),
    ("--vscode-activityWarningBadge-foreground", "#000000", "#FFFFFF"),
    ("--vscode-agentsChatInput-border", "#303031", "#D8D8D8"),
    ("--vscode-agentsNewSessionButton-border", "#303031", "#D8D8D8"),
    ("--vscode-agentsPanel-border", "#303031", "#E5E5E5"),
    ("--vscode-agentsWindowGraphic-orange", "#D18616", "#C26E00"),
    ("--vscode-agy-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-agy-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-badge-background", "#616161", "#C4C4C4"),
    ("--vscode-badge-foreground", "#F8F8F8", "#3B3B3B"),
    ("--vscode-banner-background", "#04395E", "#005FB8"),
    ("--vscode-banner-foreground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-banner-iconForeground", "#4DAAFC", "#FFFFFF"),
    ("--vscode-breadcrumb-activeSelectionForeground", "#E0E0E0", "#2F2F2F"),
    ("--vscode-breadcrumb-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-breadcrumb-focusForeground", "#E0E0E0", "#2F2F2F"),
    ("--vscode-breadcrumb-foreground", "rgba(204, 204, 204, 0.80)", "rgba(59, 59, 59, 0.80)"),
    ("--vscode-breadcrumbPicker-background", "#202020", "#F8F8F8"),
    ("--vscode-browser-border", "transparent", "transparent"),
    ("--vscode-button-background", "#0078D4", "#005FB8"),
    ("--vscode-button-border", "rgba(255, 255, 255, 0.07)", "rgba(0, 0, 0, 0.10)"),
    ("--vscode-button-disabledBackground", "#3C3C3C", "#E5E5E5"),
    ("--vscode-button-disabledForeground", "#868686", "#8E8E8E"),
    ("--vscode-button-foreground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-button-hoverBackground", "#026EC1", "#0258A8"),
    ("--vscode-button-secondaryBackground", "#313131", "#E5E5E5"),
    ("--vscode-button-secondaryBorder", "rgba(255, 255, 255, 0.07)", "rgba(0, 0, 0, 0.10)"),
    ("--vscode-button-secondaryForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-button-secondaryHoverBackground", "#3C3C3C", "#CCCCCC"),
    ("--vscode-button-separator", "rgba(255, 255, 255, 0.40)", "rgba(255, 255, 255, 0.40)"),
    ("--vscode-chart-axis", "rgba(191, 191, 191, 0.40)", "rgba(0, 0, 0, 0.60)"),
    ("--vscode-chart-guide", "rgba(191, 191, 191, 0.20)", "rgba(0, 0, 0, 0.20)"),
    ("--vscode-chart-line", "#236B8E", "#236B8E"),
    ("--vscode-charts-blue", "#4DAAFC", "#005FB8"),
    ("--vscode-charts-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-charts-green", "#89D185", "#388A34"),
    ("--vscode-charts-lines", "rgba(204, 204, 204, 0.50)", "rgba(59, 59, 59, 0.40)"),
    ("--vscode-charts-orange", "#D18616", "#B25E09"),
    ("--vscode-charts-purple", "#B180D7", "#652D90"),
    ("--vscode-charts-red", "#F14C4C", "#E51400"),
    ("--vscode-charts-yellow", "#CCA700", "#BF8803"),
    ("--vscode-chat-avatarBackground", "#0078D4", "#005FB8"),
    ("--vscode-chat-avatarForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-chat-checkpointSeparator", "#585858", "#A9A9A9"),
    ("--vscode-chat-editedFileForeground", "#E2C08D", "#895503"),
    ("--vscode-chat-font-family", "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif", "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif"),
    ("--vscode-chat-font-size", "13px", "13px"),
    ("--vscode-chat-font-size-body-m", "13px", "13px"),
    ("--vscode-chat-fusionBadgeGradientEnd", "#A685F3", "#A685F3"),
    ("--vscode-chat-fusionBadgeGradientStart", "#94F6ED", "#94F6ED"),
    ("--vscode-chat-linesAddedForeground", "#54B054", "#107C10"),
    ("--vscode-chat-linesRemovedForeground", "#FC6A6A", "#BC2F32"),
    ("--vscode-chat-mcpCompatibilityWarningForeground", "#CCA700", "#8A6200"),
    ("--vscode-chat-requestBackground", "rgba(255, 255, 255, 0.03)", "rgba(0, 0, 0, 0.02)"),
    ("--vscode-chat-requestBorder", "rgba(255, 255, 255, 0.10)", "rgba(0, 0, 0, 0.10)"),
    ("--vscode-chat-requestBubbleBackground", "rgba(38, 79, 120, 0.30)", "rgba(0, 95, 184, 0.10)"),
    ("--vscode-chat-requestBubbleHoverBackground", "rgba(38, 79, 120, 0.45)", "rgba(0, 95, 184, 0.16)"),
    ("--vscode-chat-requestCodeBorder", "rgba(20, 77, 130, 0.72)", "rgba(0, 95, 184, 0.35)"),
    ("--vscode-chat-slashCommandBackground", "rgba(38, 71, 120, 0.40)", "rgba(173, 206, 255, 0.48)"),
    ("--vscode-chat-slashCommandForeground", "#85B6FF", "#1F4E96"),
    ("--vscode-chat-thinkingShimmer", "#FFFFFF", "#000000"),
    ("--vscode-chat-workingProgressInsidersIconForeground", "#24BFA5", "#24BFA5"),
    ("--vscode-chat-workingProgressStableIconForeground", "#007ACC", "#007ACC"),
    ("--vscode-checkbox-background", "#313131", "#F8F8F8"),
    ("--vscode-checkbox-border", "#3C3C3C", "#CECECE"),
    ("--vscode-checkbox-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-checkbox-selectBackground", "#202020", "#F8F8F8"),
    ("--vscode-checkbox-selectBorder", "#0078D4", "#005FB8"),
    ("--vscode-color-scheme", "dark", "light"),
    ("--vscode-commandCenter-activeBackground", "rgba(255, 255, 255, 0.08)", "rgba(0, 0, 0, 0.08)"),
    ("--vscode-commandCenter-activeBorder", "rgba(204, 204, 204, 0.30)", "rgba(30, 30, 30, 0.30)"),
    ("--vscode-commandCenter-activeForeground", "#CCCCCC", "#1E1E1E"),
    ("--vscode-commandCenter-background", "rgba(255, 255, 255, 0.05)", "rgba(0, 0, 0, 0.05)"),
    ("--vscode-commandCenter-border", "rgba(204, 204, 204, 0.20)", "rgba(30, 30, 30, 0.20)"),
    ("--vscode-commandCenter-debuggingBackground", "rgba(0, 120, 212, 0.26)", "rgba(253, 113, 108, 0.26)"),
    ("--vscode-commandCenter-foreground", "#CCCCCC", "#1E1E1E"),
    ("--vscode-commandCenter-inactiveBorder", "rgba(157, 157, 157, 0.25)", "rgba(139, 148, 158, 0.25)"),
    ("--vscode-commandCenter-inactiveForeground", "#9D9D9D", "#8B949E"),
    ("--vscode-debugConsole-errorForeground", "#F48771", "#A1260D"),
    ("--vscode-debugConsole-infoForeground", "#4DAAFC", "#005FB8"),
    ("--vscode-debugConsole-sourceForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-debugConsole-warningForeground", "#CCA700", "#BF8803"),
    ("--vscode-debugConsoleInputIcon-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-debugExceptionWidget-background", "#420B0D", "#F1DFDE"),
    ("--vscode-debugExceptionWidget-border", "#A31515", "#A31515"),
    ("--vscode-debugIcon-breakpointCurrentStackframeForeground", "#FFCC00", "#BE8700"),
    ("--vscode-debugIcon-breakpointDisabledForeground", "#848484", "#848484"),
    ("--vscode-debugIcon-breakpointForeground", "#E51400", "#E51400"),
    ("--vscode-debugIcon-breakpointStackframeForeground", "#89D185", "#89D185"),
    ("--vscode-debugIcon-breakpointUnverifiedForeground", "#848484", "#848484"),
    ("--vscode-debugIcon-continueForeground", "#75BEFF", "#007ACC"),
    ("--vscode-debugIcon-disconnectForeground", "#F48771", "#A1260D"),
    ("--vscode-debugIcon-pauseForeground", "#75BEFF", "#007ACC"),
    ("--vscode-debugIcon-restartForeground", "#89D185", "#388A34"),
    ("--vscode-debugIcon-startForeground", "#89D185", "#388A34"),
    ("--vscode-debugIcon-stepBackForeground", "#75BEFF", "#007ACC"),
    ("--vscode-debugIcon-stepIntoForeground", "#75BEFF", "#007ACC"),
    ("--vscode-debugIcon-stepOutForeground", "#75BEFF", "#007ACC"),
    ("--vscode-debugIcon-stepOverForeground", "#75BEFF", "#007ACC"),
    ("--vscode-debugIcon-stopForeground", "#F48771", "#A1260D"),
    ("--vscode-debugTokenExpression-boolean", "#4E94CE", "#0000FF"),
    ("--vscode-debugTokenExpression-error", "#F48771", "#E51400"),
    ("--vscode-debugTokenExpression-name", "#C586C0", "#9B46B0"),
    ("--vscode-debugTokenExpression-number", "#B5CEA8", "#098658"),
    ("--vscode-debugTokenExpression-string", "#CE9178", "#A31515"),
    ("--vscode-debugTokenExpression-type", "#4EC9B0", "#008080"),
    ("--vscode-debugTokenExpression-value", "rgba(204, 204, 204, 0.60)", "rgba(108, 108, 108, 0.80)"),
    ("--vscode-debugToolBar-background", "#181818", "#F3F3F3"),
    ("--vscode-debugView-exceptionLabelBackground", "#6C2022", "#A31515"),
    ("--vscode-debugView-exceptionLabelForeground", "#CCCCCC", "#FFFFFF"),
    ("--vscode-debugView-stateLabelBackground", "rgba(136, 136, 136, 0.27)", "rgba(136, 136, 136, 0.27)"),
    ("--vscode-debugView-stateLabelForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-debugView-valueChangedHighlight", "#569CD6", "#569CD6"),
    ("--vscode-descriptionForeground", "#9D9D9D", "#616161"),
    ("--vscode-diffEditor-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-diffEditor-diagonalFill", "rgba(204, 204, 204, 0.20)", "rgba(34, 34, 34, 0.20)"),
    ("--vscode-diffEditor-insertedLineBackground", "rgba(155, 185, 85, 0.20)", "rgba(155, 185, 85, 0.20)"),
    ("--vscode-diffEditor-insertedTextBackground", "rgba(155, 185, 85, 0.20)", "rgba(156, 204, 44, 0.25)"),
    ("--vscode-diffEditor-insertedTextBorder", "transparent", "transparent"),
    ("--vscode-diffEditor-insertedTextForeground", "inherit", "inherit"),
    ("--vscode-diffEditor-move-border", "rgba(139, 139, 139, 0.61)", "rgba(139, 139, 139, 0.61)"),
    ("--vscode-diffEditor-moveActive-border", "#FFA500", "#FFA500"),
    ("--vscode-diffEditor-removedLineBackground", "rgba(255, 0, 0, 0.20)", "rgba(255, 0, 0, 0.20)"),
    ("--vscode-diffEditor-removedTextBackground", "rgba(255, 0, 0, 0.20)", "rgba(255, 0, 0, 0.20)"),
    ("--vscode-diffEditor-removedTextBorder", "transparent", "transparent"),
    ("--vscode-diffEditor-removedTextForeground", "inherit", "inherit"),
    ("--vscode-diffEditor-unchangedCodeBackground", "rgba(116, 116, 116, 0.16)", "rgba(184, 184, 184, 0.16)"),
    ("--vscode-diffEditor-unchangedRegionBackground", "#181818", "#F8F8F8"),
    ("--vscode-diffEditor-unchangedRegionForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-diffEditor-unchangedRegionShadow", "#000000", "rgba(115, 115, 115, 0.75)"),
    ("--vscode-diffEditorGutter-insertedLineBackground", "transparent", "transparent"),
    ("--vscode-diffEditorGutter-removedLineBackground", "transparent", "transparent"),
    ("--vscode-disabledForeground", "#868686", "#8E8E8E"),
    ("--vscode-dropdown-background", "#313131", "#FFFFFF"),
    ("--vscode-dropdown-border", "#3C3C3C", "#CECECE"),
    ("--vscode-dropdown-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-dropdown-listBackground", "#1F1F1F", "#FFFFFF"),
    ("--vscode-editor-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-editor-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-editor-compositionBorder", "#FFFFFF", "#000000"),
    ("--vscode-editor-findMatchBackground", "#9E6A03", "#A8AC94"),
    ("--vscode-editor-findMatchBorder", "transparent", "transparent"),
    ("--vscode-editor-findMatchHighlightBackground", "rgba(234, 92, 0, 0.33)", "rgba(234, 92, 0, 0.33)"),
    ("--vscode-editor-findRangeHighlightBackground", "rgba(58, 61, 65, 0.40)", "rgba(180, 180, 180, 0.30)"),
    ("--vscode-editor-focusedStackFrameHighlightBackground", "rgba(122, 189, 122, 0.30)", "rgba(206, 231, 206, 0.45)"),
    ("--vscode-editor-foldBackground", "rgba(38, 79, 120, 0.30)", "rgba(173, 214, 255, 0.30)"),
    ("--vscode-editor-foldPlaceholderForeground", "#808080", "#808080"),
    ("--vscode-editor-font-family", "\"JetBrains Mono\", ui-monospace, \"SF Mono\", Menlo, Monaco, \"Courier New\", monospace", "\"JetBrains Mono\", ui-monospace, \"SF Mono\", Menlo, Monaco, \"Courier New\", monospace"),
    ("--vscode-editor-font-feature-settings", "\"liga\" 0, \"calt\" 0", "\"liga\" 0, \"calt\" 0"),
    ("--vscode-editor-font-size", "13px", "13px"),
    ("--vscode-editor-font-weight", "normal", "normal"),
    ("--vscode-editor-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-editor-hoverHighlightBackground", "rgba(38, 79, 120, 0.25)", "rgba(173, 214, 255, 0.15)"),
    ("--vscode-editor-inactiveSelectionBackground", "#3A3D41", "#E5EBF1"),
    ("--vscode-editor-inlineValuesBackground", "rgba(255, 200, 0, 0.20)", "rgba(255, 200, 0, 0.20)"),
    ("--vscode-editor-inlineValuesForeground", "rgba(255, 255, 255, 0.50)", "rgba(0, 0, 0, 0.50)"),
    ("--vscode-editor-line-height", "19px", "19px"),
    ("--vscode-editor-lineHighlightBackground", "rgba(255, 255, 255, 0.04)", "rgba(0, 0, 0, 0.04)"),
    ("--vscode-editor-lineHighlightBorder", "#282828", "#EEEEEE"),
    ("--vscode-editor-linkedEditingBackground", "rgba(255, 0, 0, 0.30)", "rgba(255, 0, 0, 0.30)"),
    ("--vscode-editor-placeholder-foreground", "rgba(255, 255, 255, 0.34)", "rgba(0, 0, 0, 0.47)"),
    ("--vscode-editor-rangeHighlightBackground", "rgba(255, 255, 255, 0.04)", "rgba(253, 255, 0, 0.20)"),
    ("--vscode-editor-rangeHighlightBorder", "transparent", "transparent"),
    ("--vscode-editor-selectionBackground", "#264F78", "#ADD6FF"),
    ("--vscode-editor-selectionForeground", "#FFFFFF", "#000000"),
    ("--vscode-editor-selectionHighlightBackground", "rgba(173, 214, 255, 0.15)", "rgba(173, 214, 255, 0.50)"),
    ("--vscode-editor-selectionHighlightBorder", "transparent", "transparent"),
    ("--vscode-editor-snippetFinalTabstopHighlightBackground", "transparent", "transparent"),
    ("--vscode-editor-snippetFinalTabstopHighlightBorder", "#525252", "rgba(10, 50, 100, 0.50)"),
    ("--vscode-editor-snippetTabstopHighlightBackground", "rgba(124, 124, 124, 0.30)", "rgba(10, 50, 100, 0.20)"),
    ("--vscode-editor-snippetTabstopHighlightBorder", "transparent", "transparent"),
    ("--vscode-editor-stackFrameHighlightBackground", "rgba(255, 255, 0, 0.20)", "rgba(255, 255, 102, 0.45)"),
    ("--vscode-editor-symbolHighlightBackground", "rgba(234, 92, 0, 0.33)", "rgba(234, 92, 0, 0.33)"),
    ("--vscode-editor-symbolHighlightBorder", "transparent", "transparent"),
    ("--vscode-editor-wordHighlightBackground", "rgba(87, 87, 87, 0.72)", "rgba(87, 87, 87, 0.25)"),
    ("--vscode-editor-wordHighlightBorder", "transparent", "transparent"),
    ("--vscode-editor-wordHighlightStrongBackground", "rgba(0, 73, 114, 0.72)", "rgba(14, 99, 156, 0.25)"),
    ("--vscode-editor-wordHighlightStrongBorder", "transparent", "transparent"),
    ("--vscode-editor-wordHighlightTextBackground", "rgba(87, 87, 87, 0.72)", "rgba(87, 87, 87, 0.25)"),
    ("--vscode-editor-wordHighlightTextBorder", "transparent", "transparent"),
    ("--vscode-editorActionList-background", "#202020", "#F8F8F8"),
    ("--vscode-editorActionList-focusBackground", "#04395E", "#E8E8E8"),
    ("--vscode-editorActionList-focusForeground", "#FFFFFF", "#000000"),
    ("--vscode-editorActionList-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-editorActiveLineNumber-foreground", "#CCCCCC", "#171184"),
    ("--vscode-editorBracketHighlight-foreground1", "#FFD700", "#0431FA"),
    ("--vscode-editorBracketHighlight-foreground2", "#DA70D6", "#319331"),
    ("--vscode-editorBracketHighlight-foreground3", "#179FFF", "#7B3814"),
    ("--vscode-editorBracketHighlight-foreground4", "#FFD700", "#0431FA"),
    ("--vscode-editorBracketHighlight-foreground5", "#DA70D6", "#319331"),
    ("--vscode-editorBracketHighlight-foreground6", "#179FFF", "#7B3814"),
    ("--vscode-editorBracketHighlight-unexpectedBracket", "rgba(255, 18, 18, 0.80)", "rgba(255, 18, 18, 0.80)"),
    ("--vscode-editorBracketMatch-background", "rgba(0, 100, 0, 0.10)", "rgba(0, 100, 0, 0.10)"),
    ("--vscode-editorBracketMatch-border", "#888888", "#B9B9B9"),
    ("--vscode-editorBracketPairGuide-activeBackground1", "#FFD700", "#0431FA"),
    ("--vscode-editorBracketPairGuide-activeBackground2", "#DA70D6", "#319331"),
    ("--vscode-editorBracketPairGuide-activeBackground3", "#179FFF", "#7B3814"),
    ("--vscode-editorBracketPairGuide-activeBackground4", "#FFD700", "#0431FA"),
    ("--vscode-editorBracketPairGuide-activeBackground5", "#DA70D6", "#319331"),
    ("--vscode-editorBracketPairGuide-activeBackground6", "#179FFF", "#7B3814"),
    ("--vscode-editorBracketPairGuide-background1", "rgba(255, 215, 0, 0.35)", "rgba(4, 49, 250, 0.35)"),
    ("--vscode-editorBracketPairGuide-background2", "rgba(218, 112, 214, 0.35)", "rgba(49, 147, 49, 0.35)"),
    ("--vscode-editorBracketPairGuide-background3", "rgba(23, 159, 255, 0.35)", "rgba(123, 56, 20, 0.35)"),
    ("--vscode-editorBracketPairGuide-background4", "rgba(255, 215, 0, 0.35)", "rgba(4, 49, 250, 0.35)"),
    ("--vscode-editorBracketPairGuide-background5", "rgba(218, 112, 214, 0.35)", "rgba(49, 147, 49, 0.35)"),
    ("--vscode-editorBracketPairGuide-background6", "rgba(23, 159, 255, 0.35)", "rgba(123, 56, 20, 0.35)"),
    ("--vscode-editorCodeLens-fontFamily", "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif", "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif"),
    ("--vscode-editorCodeLens-fontFamilyDefault", "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif", "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif"),
    ("--vscode-editorCodeLens-fontFeatureSettings", "\"liga\" 0, \"calt\" 0", "\"liga\" 0, \"calt\" 0"),
    ("--vscode-editorCodeLens-fontSize", "12px", "12px"),
    ("--vscode-editorCodeLens-foreground", "#999999", "#919191"),
    ("--vscode-editorCodeLens-lineHeight", "16px", "16px"),
    ("--vscode-editorCommentsWidget-rangeActiveBackground", "rgba(0, 120, 212, 0.16)", "rgba(0, 95, 184, 0.16)"),
    ("--vscode-editorCommentsWidget-rangeActiveBorder", "rgba(0, 120, 212, 0.60)", "rgba(0, 95, 184, 0.60)"),
    ("--vscode-editorCommentsWidget-rangeBackground", "rgba(0, 120, 212, 0.10)", "rgba(0, 95, 184, 0.10)"),
    ("--vscode-editorCommentsWidget-rangeBorder", "rgba(0, 120, 212, 0.40)", "rgba(0, 95, 184, 0.40)"),
    ("--vscode-editorCommentsWidget-resolvedBorder", "rgba(204, 204, 204, 0.50)", "rgba(97, 97, 97, 0.50)"),
    ("--vscode-editorCommentsWidget-unresolvedBorder", "#0078D4", "#005FB8"),
    ("--vscode-editorCursor-foreground", "#AEAFAD", "#000000"),
    ("--vscode-editorError-background", "transparent", "transparent"),
    ("--vscode-editorError-border", "transparent", "transparent"),
    ("--vscode-editorError-foreground", "#F14C4C", "#E51400"),
    ("--vscode-editorGhostText-background", "transparent", "transparent"),
    ("--vscode-editorGhostText-border", "transparent", "transparent"),
    ("--vscode-editorGhostText-foreground", "rgba(255, 255, 255, 0.34)", "rgba(0, 0, 0, 0.47)"),
    ("--vscode-editorGroup-border", "rgba(255, 255, 255, 0.09)", "#E5E5E5"),
    ("--vscode-editorGroup-dropBackground", "rgba(83, 89, 93, 0.50)", "rgba(38, 119, 203, 0.18)"),
    ("--vscode-editorGroup-dropIntoPromptBackground", "#202020", "#F8F8F8"),
    ("--vscode-editorGroup-dropIntoPromptForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-editorGroupHeader-connectedTabsBackground", "#2B2B2B", "#E5E5E5"),
    ("--vscode-editorGroupHeader-noTabsBackground", "#1F1F1F", "#FFFFFF"),
    ("--vscode-editorGroupHeader-tabsBackground", "#181818", "#F8F8F8"),
    ("--vscode-editorGroupHeader-tabsBorder", "#2B2B2B", "#E5E5E5"),
    ("--vscode-editorGutter-addedBackground", "#2EA043", "#2EA043"),
    ("--vscode-editorGutter-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-editorGutter-commentRangeForeground", "#37373D", "#D5D8E9"),
    ("--vscode-editorGutter-deletedBackground", "#F85149", "#F85149"),
    ("--vscode-editorGutter-foldingControlForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-editorGutter-modifiedBackground", "#0078D4", "#005FB8"),
    ("--vscode-editorHint-border", "transparent", "transparent"),
    ("--vscode-editorHint-foreground", "rgba(238, 238, 238, 0.70)", "#6C6C6C"),
    ("--vscode-editorHoverWidget-background", "#202020", "#F8F8F8"),
    ("--vscode-editorHoverWidget-border", "#454545", "#C8C8C8"),
    ("--vscode-editorHoverWidget-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-editorHoverWidget-highlightForeground", "#2AAAFF", "#0066BF"),
    ("--vscode-editorHoverWidget-statusBarBackground", "#262626", "#EFEFEF"),
    ("--vscode-editorIndentGuide-activeBackground", "#707070", "#939393"),
    ("--vscode-editorIndentGuide-activeBackground1", "#707070", "#939393"),
    ("--vscode-editorIndentGuide-background", "#404040", "#D3D3D3"),
    ("--vscode-editorIndentGuide-background1", "#404040", "#D3D3D3"),
    ("--vscode-editorInfo-background", "transparent", "transparent"),
    ("--vscode-editorInfo-border", "transparent", "transparent"),
    ("--vscode-editorInfo-foreground", "#4DAAFC", "#005FB8"),
    ("--vscode-editorInlayHint-background", "rgba(121, 121, 121, 0.18)", "rgba(100, 100, 100, 0.12)"),
    ("--vscode-editorInlayHint-foreground", "#9D9D9D", "#555555"),
    ("--vscode-editorInlayHint-parameterBackground", "rgba(121, 121, 121, 0.18)", "rgba(100, 100, 100, 0.12)"),
    ("--vscode-editorInlayHint-parameterForeground", "#9D9D9D", "#555555"),
    ("--vscode-editorInlayHint-typeBackground", "rgba(121, 121, 121, 0.18)", "rgba(100, 100, 100, 0.12)"),
    ("--vscode-editorInlayHint-typeForeground", "#9D9D9D", "#555555"),
    ("--vscode-editorLightBulb-foreground", "#FFCC00", "#DDB100"),
    ("--vscode-editorLightBulbAi-foreground", "#4DAAFC", "#005FB8"),
    ("--vscode-editorLightBulbAutoFix-foreground", "#75BEFF", "#007ACC"),
    ("--vscode-editorLineNumber-activeForeground", "#CCCCCC", "#171184"),
    ("--vscode-editorLineNumber-foreground", "#6E7681", "#6E7681"),
    ("--vscode-editorLink-activeForeground", "#4DAAFC", "#005FB8"),
    ("--vscode-editorMarkerNavigation-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-editorMarkerNavigationError-background", "#F14C4C", "#E51400"),
    ("--vscode-editorMarkerNavigationError-headerBackground", "rgba(241, 76, 76, 0.10)", "rgba(229, 20, 0, 0.10)"),
    ("--vscode-editorMarkerNavigationInfo-background", "#4DAAFC", "#005FB8"),
    ("--vscode-editorMarkerNavigationInfo-headerBackground", "rgba(77, 170, 252, 0.10)", "rgba(0, 95, 184, 0.10)"),
    ("--vscode-editorMarkerNavigationWarning-background", "#CCA700", "#BF8803"),
    ("--vscode-editorMarkerNavigationWarning-headerBackground", "rgba(204, 167, 0, 0.10)", "rgba(191, 136, 3, 0.10)"),
    ("--vscode-editorOverviewRuler-addedForeground", "rgba(46, 160, 67, 0.60)", "rgba(46, 160, 67, 0.60)"),
    ("--vscode-editorOverviewRuler-border", "#010409", "#E5E5E5"),
    ("--vscode-editorOverviewRuler-bracketMatchForeground", "#A0A0A0", "#A0A0A0"),
    ("--vscode-editorOverviewRuler-commonContentForeground", "rgba(96, 96, 96, 0.40)", "rgba(96, 96, 96, 0.40)"),
    ("--vscode-editorOverviewRuler-currentContentForeground", "rgba(64, 200, 174, 0.50)", "rgba(64, 200, 174, 0.50)"),
    ("--vscode-editorOverviewRuler-deletedForeground", "rgba(248, 81, 73, 0.60)", "rgba(248, 81, 73, 0.60)"),
    ("--vscode-editorOverviewRuler-errorForeground", "rgba(255, 18, 18, 0.70)", "rgba(255, 18, 18, 0.70)"),
    ("--vscode-editorOverviewRuler-findMatchForeground", "rgba(209, 134, 22, 0.49)", "rgba(209, 134, 22, 0.49)"),
    ("--vscode-editorOverviewRuler-incomingContentForeground", "rgba(64, 166, 255, 0.50)", "rgba(64, 166, 255, 0.50)"),
    ("--vscode-editorOverviewRuler-infoForeground", "#4DAAFC", "#005FB8"),
    ("--vscode-editorOverviewRuler-modifiedForeground", "rgba(0, 120, 212, 0.60)", "rgba(0, 95, 184, 0.60)"),
    ("--vscode-editorOverviewRuler-rangeHighlightForeground", "rgba(0, 122, 204, 0.60)", "rgba(0, 122, 204, 0.60)"),
    ("--vscode-editorOverviewRuler-selectionHighlightForeground", "rgba(160, 160, 160, 0.80)", "rgba(160, 160, 160, 0.80)"),
    ("--vscode-editorOverviewRuler-warningForeground", "#CCA700", "#BF8803"),
    ("--vscode-editorOverviewRuler-wordHighlightForeground", "rgba(160, 160, 160, 0.80)", "rgba(160, 160, 160, 0.80)"),
    ("--vscode-editorOverviewRuler-wordHighlightStrongForeground", "rgba(192, 160, 192, 0.80)", "rgba(192, 160, 192, 0.80)"),
    ("--vscode-editorPane-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-editorRuler-foreground", "#5A5A5A", "#D3D3D3"),
    ("--vscode-editorStickyScroll-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-editorStickyScroll-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-editorStickyScroll-foldingOpacityTransition", "opacity 0.5s", "opacity 0.5s"),
    ("--vscode-editorStickyScroll-scrollableWidth", "100%", "100%"),
    ("--vscode-editorStickyScroll-shadow", "#000000", "#DDDDDD"),
    ("--vscode-editorStickyScrollHover-background", "#2A2D2E", "#F0F0F0"),
    ("--vscode-editorSuggestWidget-background", "#202020", "#F8F8F8"),
    ("--vscode-editorSuggestWidget-border", "#454545", "#C8C8C8"),
    ("--vscode-editorSuggestWidget-focusHighlightForeground", "#2AAAFF", "#9DDDFF"),
    ("--vscode-editorSuggestWidget-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-editorSuggestWidget-highlightForeground", "#2AAAFF", "#0066BF"),
    ("--vscode-editorSuggestWidget-selectedBackground", "#04395E", "#E8E8E8"),
    ("--vscode-editorSuggestWidget-selectedForeground", "#FFFFFF", "#000000"),
    ("--vscode-editorSuggestWidget-selectedIconForeground", "#FFFFFF", "#000000"),
    ("--vscode-editorSuggestWidgetStatus-foreground", "rgba(204, 204, 204, 0.50)", "rgba(59, 59, 59, 0.50)"),
    ("--vscode-editorUnicodeHighlight-background", "rgba(189, 155, 3, 0.15)", "rgba(191, 136, 3, 0.15)"),
    ("--vscode-editorUnicodeHighlight-border", "#CCA700", "#BF8803"),
    ("--vscode-editorUnnecessaryCode-border", "transparent", "transparent"),
    ("--vscode-editorUnnecessaryCode-opacity", "rgba(0, 0, 0, 0.67)", "rgba(0, 0, 0, 0.47)"),
    ("--vscode-editorWarning-background", "transparent", "transparent"),
    ("--vscode-editorWarning-border", "transparent", "transparent"),
    ("--vscode-editorWarning-foreground", "#CCA700", "#BF8803"),
    ("--vscode-editorWarning-foreground-text", "#CCA700", "#BF8803"),
    ("--vscode-editorWhitespace-foreground", "rgba(227, 228, 226, 0.16)", "rgba(51, 51, 51, 0.20)"),
    ("--vscode-editorWidget-background", "#202020", "#F8F8F8"),
    ("--vscode-editorWidget-border", "#454545", "#C8C8C8"),
    ("--vscode-editorWidget-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-editorWidget-resizeBorder", "#0078D4", "#005FB8"),
    ("--vscode-errorForeground", "#F85149", "#E51400"),
    ("--vscode-errorForeground-foreground", "#F85149", "#E51400"),
    ("--vscode-errorForeground-rgb", "248, 81, 73", "229, 20, 0"),
    ("--vscode-extensionBadge-remoteBackground", "#0078D4", "#005FB8"),
    ("--vscode-extensionBadge-remoteForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-extensionButton-prominentBackground", "#0078D4", "#005FB8"),
    ("--vscode-extensionButton-prominentForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-extensionButton-prominentHoverBackground", "#026EC1", "#0258A8"),
    ("--vscode-extensionIcon-preReleaseForeground", "#1D9271", "#1D9271"),
    ("--vscode-extensionIcon-privateForeground", "rgba(255, 255, 255, 0.38)", "rgba(0, 0, 0, 0.38)"),
    ("--vscode-extensionIcon-sponsorForeground", "#D758B3", "#B51E78"),
    ("--vscode-extensionIcon-starForeground", "#FF8E00", "#DF6100"),
    ("--vscode-extensionIcon-verifiedForeground", "#4DAAFC", "#005FB8"),
    ("--vscode-focusBorder", "#0078D4", "#005FB8"),
    ("--vscode-font-family", "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif", "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif"),
    ("--vscode-font-size", "13px", "13px"),
    ("--vscode-font-weight", "normal", "normal"),
    ("--vscode-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-gitDecoration-addedResourceForeground", "#81B88B", "#587C0C"),
    ("--vscode-gitDecoration-conflictingResourceForeground", "#E4676B", "#AD0707"),
    ("--vscode-gitDecoration-deletedResourceForeground", "#C74E39", "#AD0707"),
    ("--vscode-gitDecoration-ignoredResourceForeground", "#8C8C8C", "#8E8E90"),
    ("--vscode-gitDecoration-modifiedResourceForeground", "#E2C08D", "#895503"),
    ("--vscode-gitDecoration-renamedResourceForeground", "#73C991", "#007100"),
    ("--vscode-gitDecoration-stageDeletedResourceForeground", "#C74E39", "#AD0707"),
    ("--vscode-gitDecoration-stageModifiedResourceForeground", "#E2C08D", "#895503"),
    ("--vscode-gitDecoration-submoduleResourceForeground", "#8DB9E2", "#1258A7"),
    ("--vscode-gitDecoration-untrackedResourceForeground", "#73C991", "#007100"),
    ("--vscode-hover-maxWidth", "500px", "500px"),
    ("--vscode-hover-sourceWhiteSpace", "normal", "normal"),
    ("--vscode-hover-whiteSpace", "normal", "normal"),
    ("--vscode-icon-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-icon-x-content", "\"\\ea76\"", "\"\\ea76\""),
    ("--vscode-icon-x-font-family", "codicon", "codicon"),
    ("--vscode-inlineChat-background", "#202020", "#F8F8F8"),
    ("--vscode-inlineChat-border", "#454545", "#C8C8C8"),
    ("--vscode-inlineChat-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-inlineChat-shadow", "rgba(0, 0, 0, 0.36)", "rgba(0, 0, 0, 0.16)"),
    ("--vscode-inlineChatDiff-inserted", "rgba(155, 185, 85, 0.14)", "rgba(156, 204, 44, 0.18)"),
    ("--vscode-inlineChatDiff-removed", "rgba(255, 0, 0, 0.14)", "rgba(255, 0, 0, 0.14)"),
    ("--vscode-inlineChatInput-background", "#313131", "#FFFFFF"),
    ("--vscode-inlineChatInput-border", "#454545", "#CECECE"),
    ("--vscode-inlineChatInput-focusBorder", "#0078D4", "#005FB8"),
    ("--vscode-inlineChatInput-placeholderForeground", "#989898", "#767676"),
    ("--vscode-input-background", "#313131", "#FFFFFF"),
    ("--vscode-input-border", "#3C3C3C", "#CECECE"),
    ("--vscode-input-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-input-placeholderForeground", "#989898", "#767676"),
    ("--vscode-inputOption-activeBackground", "rgba(36, 137, 219, 0.51)", "#BED6ED"),
    ("--vscode-inputOption-activeBorder", "#2488DB", "#005FB8"),
    ("--vscode-inputOption-activeForeground", "#FFFFFF", "#000000"),
    ("--vscode-inputOption-hoverBackground", "rgba(90, 93, 94, 0.50)", "rgba(184, 184, 184, 0.50)"),
    ("--vscode-inputValidation-errorBackground", "#5A1D1D", "#F2DEDE"),
    ("--vscode-inputValidation-errorBorder", "#BE1100", "#BE1100"),
    ("--vscode-inputValidation-errorForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-inputValidation-infoBackground", "#063B49", "#D6ECF2"),
    ("--vscode-inputValidation-infoBorder", "#007ACC", "#007ACC"),
    ("--vscode-inputValidation-infoForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-inputValidation-warningBackground", "#352A05", "#F6F5D2"),
    ("--vscode-inputValidation-warningBorder", "#B89500", "#B89500"),
    ("--vscode-inputValidation-warningForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-interactive-activeCodeBorder", "#007ACC", "#007ACC"),
    ("--vscode-interactive-inactiveCodeBorder", "#37373D", "#E4E6F1"),
    ("--vscode-keybindingLabel-background", "rgba(128, 128, 128, 0.17)", "rgba(221, 221, 221, 0.45)"),
    ("--vscode-keybindingLabel-border", "rgba(51, 51, 51, 0.60)", "rgba(204, 204, 204, 0.70)"),
    ("--vscode-keybindingLabel-bottomBorder", "rgba(68, 68, 68, 0.60)", "rgba(187, 187, 187, 0.77)"),
    ("--vscode-keybindingLabel-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-keybindingTable-headerBackground", "rgba(204, 204, 204, 0.04)", "rgba(59, 59, 59, 0.04)"),
    ("--vscode-keybindingTable-rowsBackground", "rgba(204, 204, 204, 0.04)", "rgba(59, 59, 59, 0.04)"),
    ("--vscode-list-activeSelectionBackground", "#04395E", "#E8E8E8"),
    ("--vscode-list-activeSelectionForeground", "#FFFFFF", "#000000"),
    ("--vscode-list-activeSelectionIconForeground", "#FFFFFF", "#000000"),
    ("--vscode-list-deemphasizedForeground", "#8C8C8C", "#8E8E90"),
    ("--vscode-list-dropBackground", "#383B3D", "#D6EBFF"),
    ("--vscode-list-dropBetweenBackground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-list-errorForeground", "#F88070", "#B01011"),
    ("--vscode-list-filterMatchBackground", "rgba(234, 92, 0, 0.33)", "rgba(234, 92, 0, 0.33)"),
    ("--vscode-list-filterMatchBorder", "transparent", "transparent"),
    ("--vscode-list-focusAndSelectionOutline", "#0078D4", "#005FB8"),
    ("--vscode-list-focusBackground", "#04395E", "#E8E8E8"),
    ("--vscode-list-focusForeground", "#FFFFFF", "#000000"),
    ("--vscode-list-focusHighlightForeground", "#2AAAFF", "#9DDDFF"),
    ("--vscode-list-focusOutline", "#0078D4", "#005FB8"),
    ("--vscode-list-highlightForeground", "#2AAAFF", "#0066BF"),
    ("--vscode-list-hoverBackground", "#2A2D2E", "#F2F2F2"),
    ("--vscode-list-hoverForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-list-inactiveSelectionBackground", "#37373D", "#E4E6F1"),
    ("--vscode-list-inactiveSelectionForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-list-inactiveSelectionIconForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-list-invalidItemForeground", "#B89500", "#B89500"),
    ("--vscode-list-warningForeground", "#CCA700", "#855F00"),
    ("--vscode-listFilterWidget-background", "#202020", "#F8F8F8"),
    ("--vscode-listFilterWidget-noMatchesOutline", "#BE1100", "#BE1100"),
    ("--vscode-listFilterWidget-outline", "transparent", "transparent"),
    ("--vscode-listFilterWidget-shadow", "rgba(0, 0, 0, 0.36)", "rgba(0, 0, 0, 0.16)"),
    ("--vscode-markdown-font-family", "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif", "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif"),
    ("--vscode-menu-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-menu-border", "#454545", "#CECECE"),
    ("--vscode-menu-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-menu-selectionBackground", "#0078D4", "#005FB8"),
    ("--vscode-menu-selectionBorder", "transparent", "transparent"),
    ("--vscode-menu-selectionForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-menu-separatorBackground", "#454545", "#D4D4D4"),
    ("--vscode-menu-shadow", "rgba(0, 0, 0, 0.36)", "rgba(0, 0, 0, 0.16)"),
    ("--vscode-menubar-selectionBackground", "rgba(90, 93, 94, 0.31)", "rgba(184, 184, 184, 0.31)"),
    ("--vscode-menubar-selectionForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-merge-commonContentBackground", "rgba(96, 96, 96, 0.16)", "rgba(96, 96, 96, 0.16)"),
    ("--vscode-merge-commonHeaderBackground", "rgba(96, 96, 96, 0.40)", "rgba(96, 96, 96, 0.40)"),
    ("--vscode-merge-currentContentBackground", "rgba(64, 200, 174, 0.20)", "rgba(64, 200, 174, 0.20)"),
    ("--vscode-merge-currentHeaderBackground", "rgba(64, 200, 174, 0.50)", "rgba(64, 200, 174, 0.50)"),
    ("--vscode-merge-incomingContentBackground", "rgba(64, 166, 255, 0.20)", "rgba(64, 166, 255, 0.20)"),
    ("--vscode-merge-incomingHeaderBackground", "rgba(64, 166, 255, 0.50)", "rgba(64, 166, 255, 0.50)"),
    ("--vscode-mergeEditor-change", "rgba(155, 185, 85, 0.20)", "rgba(155, 185, 85, 0.20)"),
    ("--vscode-mergeEditor-change-word-background", "rgba(156, 204, 44, 0.20)", "rgba(156, 204, 44, 0.40)"),
    ("--vscode-mergeEditor-changeBase-background", "#4B1818", "#FFCCCC"),
    ("--vscode-mergeEditor-changeBase-word-background", "#6F1313", "#FFA3A3"),
    ("--vscode-mergeEditor-conflict", "rgba(255, 0, 0, 0.20)", "rgba(255, 0, 0, 0.20)"),
    ("--vscode-mergeEditor-conflict-unhandledUnfocused-border", "rgba(255, 166, 0, 0.48)", "#FFA600"),
    ("--vscode-mergeEditor-conflictingLines", "rgba(255, 234, 0, 0.28)", "rgba(255, 234, 0, 0.28)"),
    ("--vscode-minimap-errorHighlight", "rgba(255, 18, 18, 0.70)", "rgba(255, 18, 18, 0.70)"),
    ("--vscode-minimap-findMatchHighlight", "#D18616", "#D18616"),
    ("--vscode-minimap-foregroundOpacity", "#000000", "#000000"),
    ("--vscode-minimap-selectionHighlight", "#264F78", "#ADD6FF"),
    ("--vscode-minimap-selectionOccurrenceHighlight", "#676767", "#C9C9C9"),
    ("--vscode-minimap-warningHighlight", "#CCA700", "#BF8803"),
    ("--vscode-minimapGutter-addedBackground", "#2EA043", "#2EA043"),
    ("--vscode-minimapGutter-deletedBackground", "#F85149", "#F85149"),
    ("--vscode-minimapGutter-modifiedBackground", "#0078D4", "#005FB8"),
    ("--vscode-minimapSlider-activeBackground", "rgba(191, 191, 191, 0.20)", "rgba(0, 0, 0, 0.30)"),
    ("--vscode-minimapSlider-background", "rgba(121, 121, 121, 0.20)", "rgba(100, 100, 100, 0.20)"),
    ("--vscode-minimapSlider-hoverBackground", "rgba(100, 100, 100, 0.35)", "rgba(100, 100, 100, 0.35)"),
    ("--vscode-modernActivityBar-border", "#252526", "#E5E5E5"),
    ("--vscode-modernActivityBarItem-activeBackground", "rgba(255, 255, 255, 0.13)", "#E4E6F1"),
    ("--vscode-modernActivityBarItem-hoverBackground", "rgba(255, 255, 255, 0.07)", "#F2F2F2"),
    ("--vscode-multiDiffEditor-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-multiDiffEditor-border", "#2B2B2B", "#CCCCCC"),
    ("--vscode-multiDiffEditor-headerBackground", "#262626", "#F8F8F8"),
    ("--vscode-notebook-cellBorderColor", "#37373D", "#E5E5E5"),
    ("--vscode-notebook-cellEditorBackground", "#181818", "#F8F8F8"),
    ("--vscode-notebook-cellInsertionIndicator", "#0078D4", "#005FB8"),
    ("--vscode-notebook-cellStatusBarItemHoverBackground", "rgba(255, 255, 255, 0.15)", "rgba(0, 0, 0, 0.08)"),
    ("--vscode-notebook-cellToolbarSeparator", "rgba(128, 128, 128, 0.35)", "rgba(128, 128, 128, 0.35)"),
    ("--vscode-notebook-editorBackground", "#1F1F1F", "#FFFFFF"),
    ("--vscode-notebook-focusedCellBorder", "#0078D4", "#005FB8"),
    ("--vscode-notebook-focusedEditorBorder", "#0078D4", "#005FB8"),
    ("--vscode-notebook-inactiveFocusedCellBorder", "#37373D", "#E5E5E5"),
    ("--vscode-notebook-selectedCellBackground", "#37373D", "rgba(200, 221, 241, 0.31)"),
    ("--vscode-notebook-selectedCellBorder", "#37373D", "#E5E5E5"),
    ("--vscode-notebook-symbolHighlightBackground", "rgba(255, 255, 255, 0.04)", "rgba(253, 255, 0, 0.20)"),
    ("--vscode-notebookScrollbarSlider-activeBackground", "rgba(191, 191, 191, 0.40)", "rgba(0, 0, 0, 0.60)"),
    ("--vscode-notebookScrollbarSlider-background", "rgba(121, 121, 121, 0.40)", "rgba(100, 100, 100, 0.40)"),
    ("--vscode-notebookScrollbarSlider-hoverBackground", "rgba(100, 100, 100, 0.70)", "rgba(100, 100, 100, 0.65)"),
    ("--vscode-notebookStatusErrorIcon-foreground", "#F85149", "#E51400"),
    ("--vscode-notebookStatusRunningIcon-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-notebookStatusSuccessIcon-foreground", "#89D185", "#388A34"),
    ("--vscode-notificationCenterHeader-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-notificationCenterHeader-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-notificationLink-foreground", "#4DAAFC", "#005FB8"),
    ("--vscode-notifications-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-notifications-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-notifications-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-notificationsErrorIcon-foreground", "#F14C4C", "#E51400"),
    ("--vscode-notificationsInfoIcon-foreground", "#4DAAFC", "#005FB8"),
    ("--vscode-notificationsWarningIcon-foreground", "#CCA700", "#BF8803"),
    ("--vscode-panel-background", "#181818", "#F8F8F8"),
    ("--vscode-panel-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-panel-dropBorder", "#CCCCCC", "#3B3B3B"),
    ("--vscode-panelInput-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-panelSection-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-panelSection-dropBackground", "rgba(83, 89, 93, 0.50)", "rgba(38, 119, 203, 0.18)"),
    ("--vscode-panelSectionHeader-background", "rgba(128, 128, 128, 0.20)", "rgba(128, 128, 128, 0.20)"),
    ("--vscode-panelStickyScroll-background", "#181818", "#F8F8F8"),
    ("--vscode-panelStickyScroll-shadow", "#000000", "#DDDDDD"),
    ("--vscode-panelTitle-activeBorder", "#0078D4", "#005FB8"),
    ("--vscode-panelTitle-activeForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-panelTitle-inactiveForeground", "#9D9D9D", "#616161"),
    ("--vscode-parameterHintsWidget-editorFontFamily", "\"JetBrains Mono\", \"SF Mono\", Menlo, Monaco, \"Courier New\", monospace", "\"JetBrains Mono\", \"SF Mono\", Menlo, Monaco, \"Courier New\", monospace"),
    ("--vscode-parameterHintsWidget-editorFontFamilyDefault", "\"JetBrains Mono\", \"SF Mono\", Menlo, Monaco, \"Courier New\", monospace", "\"JetBrains Mono\", \"SF Mono\", Menlo, Monaco, \"Courier New\", monospace"),
    ("--vscode-peekView-border", "#0078D4", "#005FB8"),
    ("--vscode-peekViewEditor-background", "#1F1F1F", "#F2F8FC"),
    ("--vscode-peekViewEditor-matchHighlightBackground", "rgba(187, 128, 9, 0.40)", "rgba(187, 128, 9, 0.40)"),
    ("--vscode-peekViewEditor-matchHighlightBorder", "transparent", "transparent"),
    ("--vscode-peekViewEditorGutter-background", "#1F1F1F", "#F2F8FC"),
    ("--vscode-peekViewEditorStickyScroll-background", "#1F1F1F", "#F2F8FC"),
    ("--vscode-peekViewResult-background", "#1F1F1F", "#FFFFFF"),
    ("--vscode-peekViewResult-fileForeground", "#FFFFFF", "#1E1E1E"),
    ("--vscode-peekViewResult-lineForeground", "#BBBBBB", "#646465"),
    ("--vscode-peekViewResult-matchHighlightBackground", "rgba(187, 128, 9, 0.40)", "rgba(187, 128, 9, 0.40)"),
    ("--vscode-peekViewResult-selectionBackground", "rgba(51, 153, 255, 0.20)", "rgba(51, 153, 255, 0.20)"),
    ("--vscode-peekViewResult-selectionForeground", "#FFFFFF", "#6C6C6C"),
    ("--vscode-peekViewTitle-background", "#252526", "#F3F3F3"),
    ("--vscode-peekViewTitleDescription-foreground", "rgba(204, 204, 204, 0.70)", "#616161"),
    ("--vscode-peekViewTitleLabel-foreground", "#FFFFFF", "#000000"),
    ("--vscode-pickerGroup-border", "#3C3C3C", "#E5E5E5"),
    ("--vscode-pickerGroup-foreground", "#3794FF", "#005FB8"),
    ("--vscode-ports-iconRunningProcessForeground", "#369432", "#369432"),
    ("--vscode-problemsErrorIcon-foreground", "#F14C4C", "#E51400"),
    ("--vscode-problemsInfoIcon-foreground", "#4DAAFC", "#005FB8"),
    ("--vscode-problemsWarningIcon-foreground", "#CCA700", "#BF8803"),
    ("--vscode-profileBadge-background", "#4D4D4D", "#C4C4C4"),
    ("--vscode-progressBar-background", "#0078D4", "#005FB8"),
    ("--vscode-quickInput-background", "#222222", "#F8F8F8"),
    ("--vscode-quickInput-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-quickInputList-focusBackground", "#04395E", "#005FB8"),
    ("--vscode-quickInputList-focusForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-quickInputList-focusIconForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-quickInputTitle-background", "rgba(255, 255, 255, 0.10)", "rgba(0, 0, 0, 0.06)"),
    ("--vscode-radio-activeBackground", "rgba(36, 137, 219, 0.51)", "#BED6ED"),
    ("--vscode-radio-activeBorder", "#2488DB", "#005FB8"),
    ("--vscode-radio-activeForeground", "#FFFFFF", "#000000"),
    ("--vscode-radio-inactiveBorder", "rgba(255, 255, 255, 0.20)", "rgba(0, 0, 0, 0.20)"),
    ("--vscode-radio-inactiveHoverBackground", "rgba(90, 93, 94, 0.50)", "rgba(184, 184, 184, 0.50)"),
    ("--vscode-sash-hover-size", "4px", "4px"),
    ("--vscode-sash-hoverBorder", "#0078D4", "#005FB8"),
    ("--vscode-sash-size", "4px", "4px"),
    ("--vscode-scm-providerBorder", "#454545", "#C8C8C8"),
    ("--vscode-scrollbar-shadow", "#000000", "#DDDDDD"),
    ("--vscode-scrollbarSlider-activeBackground", "rgba(191, 191, 191, 0.40)", "rgba(0, 0, 0, 0.60)"),
    ("--vscode-scrollbarSlider-background", "rgba(121, 121, 121, 0.40)", "rgba(100, 100, 100, 0.40)"),
    ("--vscode-scrollbarSlider-hoverBackground", "rgba(100, 100, 100, 0.70)", "rgba(100, 100, 100, 0.65)"),
    ("--vscode-searchEditor-findMatchBackground", "rgba(234, 92, 0, 0.22)", "rgba(234, 92, 0, 0.22)"),
    ("--vscode-searchEditor-textInputBorder", "#3C3C3C", "#CECECE"),
    ("--vscode-selection-background", "#264F78", "#ADD6FF"),
    ("--vscode-settings-checkboxBackground", "#313131", "#F8F8F8"),
    ("--vscode-settings-checkboxBorder", "#3C3C3C", "#CECECE"),
    ("--vscode-settings-checkboxForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-settings-dropdownBackground", "#313131", "#FFFFFF"),
    ("--vscode-settings-dropdownBorder", "#3C3C3C", "#CECECE"),
    ("--vscode-settings-dropdownForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-settings-dropdownListBorder", "#454545", "#C8C8C8"),
    ("--vscode-settings-focusedRowBackground", "rgba(42, 45, 46, 0.60)", "rgba(242, 242, 242, 0.60)"),
    ("--vscode-settings-focusedRowBorder", "#0078D4", "#005FB8"),
    ("--vscode-settings-headerBorder", "#2B2B2B", "#E5E5E5"),
    ("--vscode-settings-headerForeground", "#FFFFFF", "#1F1F1F"),
    ("--vscode-settings-modifiedItemIndicator", "rgba(187, 128, 9, 0.40)", "rgba(187, 128, 9, 0.40)"),
    ("--vscode-settings-numberInputBackground", "#313131", "#FFFFFF"),
    ("--vscode-settings-numberInputBorder", "#3C3C3C", "#CECECE"),
    ("--vscode-settings-numberInputForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-settings-rowHoverBackground", "rgba(42, 45, 46, 0.30)", "rgba(242, 242, 242, 0.30)"),
    ("--vscode-settings-sashBorder", "#2B2B2B", "#E5E5E5"),
    ("--vscode-settings-textInputBackground", "#313131", "#FFFFFF"),
    ("--vscode-settings-textInputBorder", "#3C3C3C", "#CECECE"),
    ("--vscode-settings-textInputForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-sideBar-background", "#181818", "#F8F8F8"),
    ("--vscode-sideBar-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-sideBar-dropBackground", "rgba(83, 89, 93, 0.50)", "rgba(38, 119, 203, 0.18)"),
    ("--vscode-sideBar-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-sideBarActivityBarTop-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-sideBarSectionHeader-background", "#181818", "#F8F8F8"),
    ("--vscode-sideBarSectionHeader-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-sideBarSectionHeader-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-sideBarStickyScroll-background", "#181818", "#F8F8F8"),
    ("--vscode-sideBarStickyScroll-shadow", "#000000", "#DDDDDD"),
    ("--vscode-sideBarTitle-background", "#181818", "#F8F8F8"),
    ("--vscode-sideBarTitle-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-sideBySideEditor-horizontalBorder", "#2B2B2B", "#E5E5E5"),
    ("--vscode-sideBySideEditor-verticalBorder", "#2B2B2B", "#E5E5E5"),
    ("--vscode-sidebar-background", "#181818", "#F8F8F8"),
    ("--vscode-simpleFindWidget-sashBorder", "#454545", "#C8C8C8"),
    ("--vscode-statusBar-background", "#181818", "#F8F8F8"),
    ("--vscode-statusBar-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-statusBar-debuggingBackground", "#0078D4", "#FD716C"),
    ("--vscode-statusBar-debuggingForeground", "#FFFFFF", "#000000"),
    ("--vscode-statusBar-focusBorder", "#0078D4", "#005FB8"),
    ("--vscode-statusBar-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-statusBar-inactiveBackground", "#1F1F1F", "#F8F8F8"),
    ("--vscode-statusBar-noFolderBackground", "#1F1F1F", "#F8F8F8"),
    ("--vscode-statusBar-noFolderForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-statusBarItem-activeBackground", "rgba(255, 255, 255, 0.18)", "rgba(255, 255, 255, 0.18)"),
    ("--vscode-statusBarItem-compactHoverBackground", "rgba(255, 255, 255, 0.20)", "#CCCCCC"),
    ("--vscode-statusBarItem-errorBackground", "#B91007", "#C72E0F"),
    ("--vscode-statusBarItem-errorForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-statusBarItem-errorHoverBackground", "rgba(241, 241, 241, 0.20)", "rgba(31, 31, 31, 0.07)"),
    ("--vscode-statusBarItem-errorHoverForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-statusBarItem-focusBorder", "#0078D4", "#005FB8"),
    ("--vscode-statusBarItem-hoverBackground", "rgba(241, 241, 241, 0.20)", "rgba(31, 31, 31, 0.07)"),
    ("--vscode-statusBarItem-hoverForeground", "#FFFFFF", "#000000"),
    ("--vscode-statusBarItem-offlineBackground", "#6C1717", "#6C1717"),
    ("--vscode-statusBarItem-offlineForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-statusBarItem-offlineHoverBackground", "rgba(241, 241, 241, 0.20)", "rgba(31, 31, 31, 0.07)"),
    ("--vscode-statusBarItem-offlineHoverForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-statusBarItem-prominentBackground", "rgba(110, 118, 129, 0.40)", "rgba(110, 118, 129, 0.40)"),
    ("--vscode-statusBarItem-prominentForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-statusBarItem-prominentHoverBackground", "rgba(241, 241, 241, 0.20)", "rgba(31, 31, 31, 0.07)"),
    ("--vscode-statusBarItem-prominentHoverForeground", "#FFFFFF", "#000000"),
    ("--vscode-statusBarItem-remoteBackground", "#0078D4", "#005FB8"),
    ("--vscode-statusBarItem-remoteForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-statusBarItem-remoteHoverBackground", "#026EC1", "#0258A8"),
    ("--vscode-statusBarItem-remoteHoverForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-statusBarItem-warningBackground", "#7A6400", "#725102"),
    ("--vscode-statusBarItem-warningForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-statusBarItem-warningHoverBackground", "rgba(241, 241, 241, 0.20)", "rgba(31, 31, 31, 0.07)"),
    ("--vscode-statusBarItem-warningHoverForeground", "#FFFFFF", "#FFFFFF"),
    ("--vscode-strongForeground", "#FFFFFF", "#000000"),
    ("--vscode-surface-border", "#252526", "#E5E5E5"),
    ("--vscode-symbolIcon-arrayForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-booleanForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-classForeground", "#EE9D28", "#D67E00"),
    ("--vscode-symbolIcon-colorForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-constantForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-constructorForeground", "#B180D7", "#652D90"),
    ("--vscode-symbolIcon-enumeratorForeground", "#EE9D28", "#D67E00"),
    ("--vscode-symbolIcon-enumeratorMemberForeground", "#75BEFF", "#007ACC"),
    ("--vscode-symbolIcon-eventForeground", "#EE9D28", "#D67E00"),
    ("--vscode-symbolIcon-fieldForeground", "#75BEFF", "#007ACC"),
    ("--vscode-symbolIcon-fileForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-folderForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-functionForeground", "#B180D7", "#652D90"),
    ("--vscode-symbolIcon-interfaceForeground", "#75BEFF", "#007ACC"),
    ("--vscode-symbolIcon-keyForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-keywordForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-methodForeground", "#B180D7", "#652D90"),
    ("--vscode-symbolIcon-moduleForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-namespaceForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-nullForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-numberForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-objectForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-operatorForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-packageForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-propertyForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-referenceForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-snippetForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-stringForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-structForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-textForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-typeParameterForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-unitForeground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-symbolIcon-variableForeground", "#75BEFF", "#007ACC"),
    ("--vscode-tab-activeBackground", "#1F1F1F", "#FFFFFF"),
    ("--vscode-tab-activeBorder", "#1F1F1F", "#F8F8F8"),
    ("--vscode-tab-activeBorderTop", "#0078D4", "#005FB8"),
    ("--vscode-tab-activeForeground", "#FFFFFF", "#3B3B3B"),
    ("--vscode-tab-activeModifiedBorder", "#3399CC", "#33AAEE"),
    ("--vscode-tab-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-tab-dragAndDropBorder", "#FFFFFF", "#3B3B3B"),
    ("--vscode-tab-hoverBackground", "#1F1F1F", "#FFFFFF"),
    ("--vscode-tab-inactiveBackground", "#181818", "#F8F8F8"),
    ("--vscode-tab-inactiveForeground", "#9D9D9D", "#616161"),
    ("--vscode-tab-inactiveModifiedBorder", "rgba(51, 153, 204, 0.50)", "rgba(51, 170, 238, 0.50)"),
    ("--vscode-tab-lastPinnedBorder", "rgba(204, 204, 204, 0.20)", "#D4D4D4"),
    ("--vscode-tab-selectedBackground", "#222222", "#FFFFFF"),
    ("--vscode-tab-selectedBorderTop", "#6CADDF", "#68A3DA"),
    ("--vscode-tab-selectedForeground", "rgba(255, 255, 255, 0.63)", "rgba(51, 51, 51, 0.70)"),
    ("--vscode-tab-unfocusedActiveBackground", "#1F1F1F", "#FFFFFF"),
    ("--vscode-tab-unfocusedActiveBorder", "#1F1F1F", "#F8F8F8"),
    ("--vscode-tab-unfocusedActiveBorderTop", "#2B2B2B", "#E5E5E5"),
    ("--vscode-tab-unfocusedActiveForeground", "rgba(255, 255, 255, 0.50)", "rgba(59, 59, 59, 0.70)"),
    ("--vscode-tab-unfocusedActiveModifiedBorder", "rgba(51, 153, 204, 0.50)", "rgba(51, 170, 238, 0.70)"),
    ("--vscode-tab-unfocusedHoverBackground", "#1F1F1F", "#F8F8F8"),
    ("--vscode-tab-unfocusedInactiveBackground", "#181818", "#F8F8F8"),
    ("--vscode-tab-unfocusedInactiveForeground", "rgba(157, 157, 157, 0.50)", "rgba(97, 97, 97, 0.50)"),
    ("--vscode-tab-unfocusedInactiveModifiedBorder", "rgba(51, 153, 204, 0.25)", "rgba(51, 170, 238, 0.25)"),
    ("--vscode-terminal-ansiBlack", "#000000", "#000000"),
    ("--vscode-terminal-ansiBlue", "#3B8EEA", "#0451A5"),
    ("--vscode-terminal-ansiBrightBlack", "#666666", "#666666"),
    ("--vscode-terminal-ansiBrightBlue", "#4DAAFC", "#005FB8"),
    ("--vscode-terminal-ansiBrightCyan", "#29B8DB", "#0598BC"),
    ("--vscode-terminal-ansiBrightGreen", "#23D18B", "#14CE14"),
    ("--vscode-terminal-ansiBrightMagenta", "#D670D6", "#BC05BC"),
    ("--vscode-terminal-ansiBrightRed", "#F14C4C", "#CD3131"),
    ("--vscode-terminal-ansiBrightWhite", "#E5E5E5", "#A5A5A5"),
    ("--vscode-terminal-ansiBrightYellow", "#F5F543", "#B5BA00"),
    ("--vscode-terminal-ansiCyan", "#11A8CD", "#0598BC"),
    ("--vscode-terminal-ansiGreen", "#0DBC79", "#107C10"),
    ("--vscode-terminal-ansiMagenta", "#BC3FBC", "#BC05BC"),
    ("--vscode-terminal-ansiRed", "#CD3131", "#CD3131"),
    ("--vscode-terminal-ansiWhite", "#E5E5E5", "#555555"),
    ("--vscode-terminal-ansiYellow", "#E5E510", "#949800"),
    ("--vscode-terminal-background", "#181818", "#F8F8F8"),
    ("--vscode-terminal-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-terminal-dropBackground", "rgba(83, 89, 93, 0.50)", "rgba(38, 119, 203, 0.18)"),
    ("--vscode-terminal-findMatchBackground", "#9E6A03", "#A8AC94"),
    ("--vscode-terminal-findMatchHighlightBackground", "rgba(234, 92, 0, 0.33)", "rgba(234, 92, 0, 0.33)"),
    ("--vscode-terminal-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-terminal-hoverHighlightBackground", "rgba(38, 79, 120, 0.13)", "rgba(173, 214, 255, 0.07)"),
    ("--vscode-terminal-inactiveSelectionBackground", "#3A3D41", "#E5EBF1"),
    ("--vscode-terminal-initialHintForeground", "rgba(255, 255, 255, 0.34)", "rgba(0, 0, 0, 0.47)"),
    ("--vscode-terminal-selectionBackground", "rgba(38, 79, 120, 0.71)", "rgba(0, 95, 184, 0.22)"),
    ("--vscode-terminal-tab-activeBorder", "#0078D4", "#005FB8"),
    ("--vscode-terminalCommandDecoration-defaultBackground", "rgba(255, 255, 255, 0.25)", "rgba(0, 0, 0, 0.25)"),
    ("--vscode-terminalCommandDecoration-errorBackground", "#F14C4C", "#E51400"),
    ("--vscode-terminalCommandDecoration-successBackground", "#1B81A8", "#2090D3"),
    ("--vscode-terminalCommandGuide-foreground", "#37373D", "#E4E6F1"),
    ("--vscode-terminalCursor-background", "#181818", "#FFFFFF"),
    ("--vscode-terminalCursor-foreground", "#AEAFAD", "#005FB8"),
    ("--vscode-terminalOverviewRuler-border", "#010409", "#E5E5E5"),
    ("--vscode-terminalOverviewRuler-cursorForeground", "rgba(160, 160, 160, 0.80)", "rgba(160, 160, 160, 0.80)"),
    ("--vscode-terminalOverviewRuler-findMatchForeground", "rgba(209, 134, 22, 0.49)", "rgba(209, 134, 22, 0.49)"),
    ("--vscode-terminalStickyScrollHover-background", "#2A2D2E", "#F0F0F0"),
    ("--vscode-testing-iconErrored", "#F14C4C", "#F14C4C"),
    ("--vscode-testing-iconFailed", "#F14C4C", "#F14C4C"),
    ("--vscode-testing-iconPassed", "#73C991", "#73C991"),
    ("--vscode-testing-iconQueued", "#CCA700", "#CCA700"),
    ("--vscode-testing-iconSkipped", "#848484", "#848484"),
    ("--vscode-testing-iconUnset", "#848484", "#848484"),
    ("--vscode-testing-message", "#F14C4C", "#E51400"),
    ("--vscode-testing-peekBorder", "#F14C4C", "#E51400"),
    ("--vscode-testing-peekHeaderBackground", "rgba(241, 76, 76, 0.10)", "rgba(229, 20, 0, 0.10)"),
    ("--vscode-testing-runAction", "#73C991", "#73C991"),
    ("--vscode-textBlockQuote-background", "#2B2B2B", "#F8F8F8"),
    ("--vscode-textBlockQuote-border", "#616161", "#E5E5E5"),
    ("--vscode-textBlockQuote-foreground", "#CCCCCC", "#3B3B3B"),
    ("--vscode-textCodeBlock-background", "#2B2B2B", "#F8F8F8"),
    ("--vscode-textLink-activeForeground", "#6BCEFF", "#004E98"),
    ("--vscode-textLink-foreground", "#4DAAFC", "#005FB8"),
    ("--vscode-textPreformat-background", "#3C3C3C", "rgba(0, 0, 0, 0.08)"),
    ("--vscode-textPreformat-foreground", "#D0D0D0", "#3B3B3B"),
    ("--vscode-textSeparator-foreground", "#2B2B2B", "#E5E5E5"),
    ("--vscode-titleBar-activeBackground", "#181818", "#F8F8F8"),
    ("--vscode-titleBar-activeForeground", "#CCCCCC", "#1E1E1E"),
    ("--vscode-titleBar-border", "#2B2B2B", "#E5E5E5"),
    ("--vscode-titleBar-inactiveBackground", "#1F1F1F", "#F8F8F8"),
    ("--vscode-titleBar-inactiveForeground", "#9D9D9D", "#8B949E"),
    ("--vscode-toolbar-activeBackground", "rgba(99, 102, 103, 0.36)", "rgba(166, 166, 166, 0.36)"),
    ("--vscode-toolbar-background", "transparent", "transparent"),
    ("--vscode-toolbar-hoverBackground", "rgba(90, 93, 94, 0.31)", "rgba(184, 184, 184, 0.31)"),
    ("--vscode-tree-inactiveIndentGuidesStroke", "rgba(88, 88, 88, 0.40)", "rgba(169, 169, 169, 0.40)"),
    ("--vscode-tree-indentGuidesStroke", "#585858", "#A9A9A9"),
    ("--vscode-tree-tableColumnsBorder", "rgba(204, 204, 204, 0.13)", "rgba(97, 97, 97, 0.13)"),
    ("--vscode-tree-tableOddRowsBackground", "rgba(204, 204, 204, 0.04)", "rgba(97, 97, 97, 0.04)"),
    ("--vscode-welcomePage-progress", "#0078D4", "#005FB8"),
    ("--vscode-welcomePage-progress-background", "#313131", "#FFFFFF"),
    ("--vscode-welcomePage-progress-foreground", "#0078D4", "#005FB8"),
    ("--vscode-welcomePage-tileBackground", "#2B2B2B", "#F3F3F3"),
    ("--vscode-welcomePage-tileBorder", "rgba(255, 255, 255, 0.10)", "rgba(0, 0, 0, 0.10)"),
    ("--vscode-welcomePage-tileHoverBackground", "#363636", "#DBDBDB"),
    ("--vscode-welcomePage-tileShadow", "rgba(0, 0, 0, 0.36)", "rgba(0, 0, 0, 0.16)"),
    ("--vscode-widget-border", "#313131", "#E5E5E5"),
    ("--vscode-widget-shadow", "rgba(0, 0, 0, 0.36)", "rgba(0, 0, 0, 0.16)"),
];

/// Ensures an opaque foreground color meets at least `min_ratio` WCAG 2.1 contrast
/// against `bg`, falling back to `fallback_hex` when `candidate` is under-contrasted.
#[inline]
fn readable_hex_or_fallback(
    candidate: ColorRgba,
    bg: ColorRgba,
    min_ratio: f64,
    fallback_hex: &str,
) -> String {
    if candidate.contrast_ratio(bg) >= min_ratio {
        candidate.to_hex()
    } else {
        fallback_hex.to_string()
    }
}

/// Generates 760+ standard `--vscode-*` CSS custom properties aligned 1:1 with
/// official VS Code Dark Modern & Light Modern and `aexus_design::ThemeTokens`.
pub fn theme_css_vars(tokens: &ThemeTokens, kind: ThemeKind) -> BTreeMap<String, String> {
    let is_dark = matches!(kind, ThemeKind::Dark);
    let mut vars = BTreeMap::new();

    for &(name, dark_val, light_val) in OFFICIAL_VSCODE_CSS_VARS {
        let val = if is_dark { dark_val } else { light_val };
        vars.insert(name.to_string(), val.to_string());
    }

    let mut set = |k: &str, v: String| {
        vars.insert(k.to_string(), v);
    };

    // Synchronize core structural workbench tokens from `ThemeTokens` while keeping
    // official VS Code Modern semantics and WCAG contrast floors intact.
    set("--vscode-foreground", tokens.text_primary.to_hex());
    set("--vscode-icon-foreground", tokens.text_primary.to_hex());
    set("--vscode-focusBorder", tokens.border_focus.to_hex());
    set("--vscode-sash-hoverBorder", tokens.border_focus.to_hex());
    set("--vscode-selection-background", tokens.selection_bg.to_hex());

    set("--vscode-editor-background", tokens.editor_bg.to_hex());
    set("--vscode-editorPane-background", tokens.editor_bg.to_hex());
    set("--vscode-editorGutter-background", tokens.editor_bg.to_hex());
    set("--vscode-editorStickyScroll-background", tokens.editor_bg.to_hex());
    set("--vscode-breadcrumb-background", tokens.editor_bg.to_hex());
    set("--vscode-agy-background", tokens.editor_bg.to_hex());
    set("--vscode-editor-foreground", tokens.text_primary.to_hex());
    set("--vscode-agy-foreground", tokens.text_primary.to_hex());
    set("--vscode-editor-selectionBackground", tokens.selection_bg.to_hex());
    set("--vscode-editor-lineHighlightBackground", tokens.active_line_bg.to_hex());
    set("--vscode-editorLineNumber-foreground", tokens.line_number_fg.to_hex());
    set(
        "--vscode-editorLineNumber-activeForeground",
        tokens.line_number_active_fg.to_hex(),
    );
    set(
        "--vscode-editorActiveLineNumber-foreground",
        tokens.line_number_active_fg.to_hex(),
    );

    set("--vscode-sideBar-background", tokens.sidebar_bg.to_hex());
    set("--vscode-sidebar-background", tokens.sidebar_bg.to_hex());
    set("--vscode-sideBarTitle-background", tokens.sidebar_bg.to_hex());
    set("--vscode-sideBarSectionHeader-background", tokens.sidebar_bg.to_hex());
    set("--vscode-sideBar-foreground", tokens.text_primary.to_hex());
    set("--vscode-sideBarSectionHeader-foreground", tokens.text_primary.to_hex());
    set("--vscode-sideBar-border", tokens.border_subtle.to_hex());

    set("--vscode-panel-background", tokens.panel_bg.to_hex());
    set("--vscode-panel-border", tokens.border_subtle.to_hex());
    set("--vscode-activityBar-background", tokens.activity_bar_bg.to_hex());
    set("--vscode-activityBar-foreground", tokens.activity_bar_fg.to_hex());
    set(
        "--vscode-activityBar-inactiveForeground",
        tokens.activity_bar_inactive_fg.to_hex(),
    );
    set("--vscode-titleBar-activeBackground", tokens.titlebar_bg.to_hex());
    set("--vscode-statusBar-background", tokens.status_bar_bg.to_hex());
    set("--vscode-statusBar-foreground", tokens.status_bar_fg.to_hex());

    set("--vscode-tab-activeBackground", tokens.tab_active_bg.to_hex());
    set("--vscode-tab-inactiveBackground", tokens.tab_inactive_bg.to_hex());
    set("--vscode-tab-border", tokens.border_subtle.to_hex());

    set("--vscode-input-background", tokens.input_bg.to_hex());
    set("--vscode-input-foreground", tokens.text_primary.to_hex());
    set("--vscode-input-border", tokens.input_border.to_hex());
    set(
        "--vscode-input-placeholderForeground",
        tokens.input_placeholder.to_hex(),
    );
    set("--vscode-button-background", tokens.button_bg.to_hex());
    set("--vscode-button-hoverBackground", tokens.button_hover_bg.to_hex());

    set("--vscode-list-hoverBackground", tokens.list_hover_bg.to_hex());
    set(
        "--vscode-list-activeSelectionBackground",
        tokens.list_active_selection_bg.to_hex(),
    );
    set(
        "--vscode-list-activeSelectionForeground",
        tokens.list_active_selection_fg.to_hex(),
    );
    set(
        "--vscode-list-inactiveSelectionBackground",
        tokens.list_inactive_selection_bg.to_hex(),
    );

    // Full 16-color Terminal ANSI palette with >= 4.5:1 readability floor on blue/brightBlue
    set("--vscode-terminal-background", tokens.terminal.background.to_hex());
    set("--vscode-terminal-foreground", tokens.terminal.foreground.to_hex());
    set(
        "--vscode-terminal-selectionBackground",
        tokens.terminal.selection.to_hex(),
    );
    set("--vscode-terminal-ansiBlack", tokens.terminal.black.to_hex());
    set("--vscode-terminal-ansiRed", tokens.terminal.red.to_hex());
    set("--vscode-terminal-ansiGreen", tokens.terminal.green.to_hex());
    set("--vscode-terminal-ansiYellow", tokens.terminal.yellow.to_hex());
    set(
        "--vscode-terminal-ansiBlue",
        readable_hex_or_fallback(
            tokens.terminal.blue,
            tokens.editor_bg,
            4.5,
            if is_dark { "#3B8EEA" } else { "#0451A5" },
        ),
    );
    set("--vscode-terminal-ansiMagenta", tokens.terminal.magenta.to_hex());
    set("--vscode-terminal-ansiCyan", tokens.terminal.cyan.to_hex());
    set("--vscode-terminal-ansiWhite", tokens.terminal.white.to_hex());
    set(
        "--vscode-terminal-ansiBrightBlack",
        tokens.terminal.bright_black.to_hex(),
    );
    set(
        "--vscode-terminal-ansiBrightRed",
        tokens.terminal.bright_red.to_hex(),
    );
    set(
        "--vscode-terminal-ansiBrightGreen",
        tokens.terminal.bright_green.to_hex(),
    );
    set(
        "--vscode-terminal-ansiBrightYellow",
        tokens.terminal.bright_yellow.to_hex(),
    );
    set(
        "--vscode-terminal-ansiBrightBlue",
        readable_hex_or_fallback(
            tokens.terminal.bright_blue,
            tokens.editor_bg,
            4.5,
            if is_dark { "#4DAAFC" } else { "#005FB8" },
        ),
    );
    set(
        "--vscode-terminal-ansiBrightMagenta",
        tokens.terminal.bright_magenta.to_hex(),
    );
    set(
        "--vscode-terminal-ansiBrightCyan",
        tokens.terminal.bright_cyan.to_hex(),
    );
    set(
        "--vscode-terminal-ansiBrightWhite",
        tokens.terminal.bright_white.to_hex(),
    );

    vars
}

/// Safely escapes a JSON string so it can be embedded as a JS string literal
/// inside `evaluateJavaScript:`.
pub fn escape_js_string_literal(raw: &str) -> String {
    let encoded = serde_json::to_string(raw).unwrap_or_else(|_| "\"\"".to_string());
    encoded
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
        .replace("</", "<\\/")
}

fn build_initial_state_js_expr(initial_state_json: Option<&str>) -> String {
    let Some(raw) = initial_state_json
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "undefined")
    else {
        return "undefined".to_string();
    };
    if serde_json::from_str::<serde_json::Value>(raw).is_ok() {
        format!("JSON.parse({})", escape_js_string_literal(raw))
    } else {
        "undefined".to_string()
    }
}

/// Official VS Code WebView zero-specificity `:where(...)` base stylesheet (`#aexus-vscode-base`),
/// prepended at the top of `<head>` so extension styles always win without `!important`
/// while eliminating WebKit `#0000EE` default blue links, blurry Retina font rendering,
/// unstyled `<code>` / `<blockquote>` / `<kbd>` elements, and native white scrollbars.
const VSCODE_WEBVIEW_BASE_CSS: &str = concat!(
    "@layer vscode-default{",
    ":root{--monaco-monospace-font:var(--vscode-editor-font-family);--text-link-decoration:none;}",
    "html{-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;scrollbar-color:var(--vscode-scrollbarSlider-background) transparent;}",
    ":where(html){background-color:var(--vscode-editor-background);color:var(--vscode-foreground);}",
    ":where(body){color:var(--vscode-foreground);background-color:var(--vscode-editor-background);font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);font-weight:var(--vscode-font-weight);line-height:1.45;margin:0;overscroll-behavior-x:none;}",
    ":where(img,video){max-width:100%;max-height:100%;}",
    ":where(a,a code){color:var(--vscode-textLink-foreground);text-decoration:none;}",
    ":where(a:hover,a:active){color:var(--vscode-textLink-activeForeground);text-decoration:underline;}",
    ":where(a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,[tabindex]:focus-visible){outline:1px solid var(--vscode-focusBorder);outline-offset:-1px;}",
    ":where(code,pre,kbd,samp){font-family:var(--vscode-editor-font-family);}",
    ":where(code):not(pre code){color:var(--vscode-textPreformat-foreground);background-color:var(--vscode-textPreformat-background);padding:1px 4px;border-radius:4px;font-size:0.92em;}",
    ":where(pre){background-color:var(--vscode-textCodeBlock-background);padding:10px 12px;border-radius:6px;overflow-x:auto;}",
    ":where(pre code){background-color:transparent;padding:0;color:inherit;}",
    ":where(blockquote){margin:0;padding:4px 12px;color:var(--vscode-textBlockQuote-foreground);background:var(--vscode-textBlockQuote-background);border-left:3px solid var(--vscode-textBlockQuote-border);}",
    ":where(kbd){background-color:var(--vscode-keybindingLabel-background);color:var(--vscode-keybindingLabel-foreground);border:1px solid var(--vscode-keybindingLabel-border);border-bottom-color:var(--vscode-keybindingLabel-bottomBorder);border-radius:3px;box-shadow:inset 0 -1px 0 var(--vscode-widget-shadow);vertical-align:middle;padding:1px 4px;font-size:11px;}",
    ":where(hr){border:0;border-top:1px solid var(--vscode-textSeparator-foreground);}",
    ":where(button:not(:disabled),[role='button']:not([aria-disabled='true']),a[href],summary,select:not(:disabled)){cursor:pointer;}",
    "::selection{background-color:var(--vscode-selection-background);}",
    "::-webkit-scrollbar{width:10px;height:10px;}",
    "::-webkit-scrollbar-track{background:transparent;}",
    "::-webkit-scrollbar-corner{background-color:transparent;}",
    "::-webkit-scrollbar-thumb{background-color:var(--vscode-scrollbarSlider-background);border-radius:5px;border:2px solid transparent;background-clip:padding-box;}",
    "::-webkit-scrollbar-thumb:hover{background-color:var(--vscode-scrollbarSlider-hoverBackground);border:2px solid transparent;background-clip:padding-box;}",
    "::-webkit-scrollbar-thumb:active{background-color:var(--vscode-scrollbarSlider-activeBackground);border:2px solid transparent;background-clip:padding-box;}",
    "::highlight(find-highlight){background-color:var(--vscode-editor-findMatchHighlightBackground);}",
    "::highlight(current-find-highlight){background-color:var(--vscode-editor-findMatchBackground);}",
    "}",
);

/// Builds the `WKUserScript` injected at `WKUserScriptInjectionTimeAtDocumentStart`.
pub fn build_bootstrap_script(
    tokens: &ThemeTokens,
    kind: ThemeKind,
    initial_state_json: Option<&str>,
) -> String {
    let (_, theme_kind_str) = theme_class_and_kind(kind);
    let css_vars = theme_css_vars(tokens, kind);
    let css_vars_json = serde_json::to_string(&css_vars).unwrap_or_else(|_| "{}".to_string());
    let initial_state_expr = build_initial_state_js_expr(initial_state_json);
    let base_css_lit = escape_js_string_literal(VSCODE_WEBVIEW_BASE_CSS);
    let theme_kind_lit =
        serde_json::to_string(theme_kind_str).unwrap_or_else(|_| "\"vscode-dark\"".to_string());

    format!(
        r#"(() => {{
  if (window.__aexusVscodeBootstrapped) return;
  window.__aexusVscodeBootstrapped = true;

  let isTopFrame = true;
  try {{
    isTopFrame = (window === window.top);
  }} catch (_) {{
    isTopFrame = false;
  }}

  const BASE_CSS_TEXT = {base_css_lit};
  let currentThemeKind = {theme_kind_lit};
  let currentCssVars = {css_vars_json};
  const boundIframes = new WeakSet();

  function ensureBaseStyleInDoc(doc) {{
    if (!doc) return;
    const head = doc.head;
    const root = doc.documentElement;
    const host = head || root;
    if (!host) return;
    let st = doc.getElementById("aexus-vscode-base");
    if (!st) {{
      st = doc.createElement("style");
      st.id = "aexus-vscode-base";
      st.textContent = BASE_CSS_TEXT;
    }}
    if (head) {{
      if (st.parentNode !== head || head.firstChild !== st) {{
        if (typeof head.prepend === "function") head.prepend(st);
        else head.insertBefore(st, head.firstChild);
      }}
    }} else if (!st.parentNode) {{
      if (typeof host.prepend === "function") host.prepend(st);
      else host.insertBefore(st, host.firstChild);
    }}
  }}

  function applyThemeToDocument(doc, themeKind, cssVarsObj) {{
    if (!doc) return;
    const isLight = themeKind === "vscode-light";
    const themeClass = isLight ? "vscode-light" : "vscode-dark";
    const themeName = isLight ? "Default Light Modern" : "Default Dark Modern";
    const applyRootAndBody = () => {{
      const root = doc.documentElement;
      if (root) {{
        root.style.colorScheme = isLight ? "light" : "dark";
        root.dataset.vscodeThemeKind = themeClass;
        root.dataset.vscodeThemeName = themeName;
        root.style.removeProperty("--vscode-contrastBorder");
        root.style.removeProperty("--vscode-contrastActiveBorder");
        if (cssVarsObj && typeof cssVarsObj === "object") {{
          for (const [k, v] of Object.entries(cssVarsObj)) {{
            root.style.setProperty(k, v);
          }}
        }}
      }}
      ensureBaseStyleInDoc(doc);
      if (doc.body) {{
        doc.body.classList.remove(
          "vscode-dark",
          "vscode-light",
          "vscode-high-contrast",
          "vscode-high-contrast-light"
        );
        doc.body.classList.add(themeClass);
        doc.body.dataset.vscodeThemeKind = themeClass;
        doc.body.dataset.vscodeThemeName = themeName;
      }}
    }};
    applyRootAndBody();
    if (!doc.body || !doc.head) {{
      doc.addEventListener("DOMContentLoaded", applyRootAndBody, {{ once: true }});
    }}
  }}

  function syncIframeTheme(iframe, visitedDocs) {{
    if (!iframe || iframe.tagName !== "IFRAME") return;
    if (!boundIframes.has(iframe)) {{
      boundIframes.add(iframe);
      iframe.addEventListener("load", () => {{
        syncIframeTheme(iframe, new Set([document]));
      }});
    }}
    try {{
      const childWin = iframe.contentWindow;
      const childDoc = iframe.contentDocument || (childWin && childWin.document);
      if (childWin && typeof childWin.__aexusApplyTheme === "function") {{
        childWin.__aexusApplyTheme(currentThemeKind, currentCssVars);
        return;
      }}
      if (childDoc && !visitedDocs.has(childDoc)) {{
        visitedDocs.add(childDoc);
        applyThemeToDocument(childDoc, currentThemeKind, currentCssVars);
        syncAllSubframesInNode(childDoc, visitedDocs);
      }}
    }} catch (_) {{}}
  }}

  function syncAllSubframesInNode(rootNode, visitedDocs) {{
    if (!rootNode) return;
    if (rootNode.nodeType === 1 && rootNode.tagName === "IFRAME") {{
      syncIframeTheme(rootNode, visitedDocs);
      return;
    }}
    if (rootNode.querySelectorAll) {{
      for (const iframe of rootNode.querySelectorAll("iframe")) {{
        syncIframeTheme(iframe, visitedDocs);
      }}
      for (const el of rootNode.querySelectorAll("*")) {{
        if (el.shadowRoot) {{
          syncAllSubframesInNode(el.shadowRoot, visitedDocs);
        }}
      }}
    }}
  }}

  window.__aexusApplyTheme = (themeKind, cssVarsObj) => {{
    if (typeof themeKind === "string" && themeKind) {{
      currentThemeKind = themeKind === "vscode-light" ? "vscode-light" : "vscode-dark";
    }}
    if (cssVarsObj && typeof cssVarsObj === "object") {{
      currentCssVars = cssVarsObj;
    }}
    applyThemeToDocument(document, currentThemeKind, currentCssVars);
    syncAllSubframesInNode(document, new Set([document]));
  }};

  if (typeof MutationObserver === "function") {{
    const installIframeObserver = () => {{
      const target = document.documentElement || document;
      if (!target || window.__aexusIframeObserverInstalled) return;
      window.__aexusIframeObserverInstalled = true;
      const obs = new MutationObserver((mutations) => {{
        let visited = null;
        for (const m of mutations) {{
          if (!m.addedNodes || m.addedNodes.length === 0) continue;
          for (const node of m.addedNodes) {{
            if (!node || node.nodeType !== 1) continue;
            if (
              node.tagName === "IFRAME" ||
              node.shadowRoot ||
              (node.querySelector && node.querySelector("iframe"))
            ) {{
              if (!visited) visited = new Set([document]);
              syncAllSubframesInNode(node, visited);
            }}
          }}
        }}
      }});
      obs.observe(target, {{ childList: true, subtree: true }});
    }};
    installIframeObserver();
    if (!document.documentElement) {{
      document.addEventListener("DOMContentLoaded", installIframeObserver, {{ once: true }});
    }}
  }}

  if (isTopFrame) {{
    let acquired = false;
    let fifoSeq = 0;
    let persistedState = {initial_state_expr};
    const origJsonStringify = JSON.stringify.bind(JSON);
    JSON.__aexusFifoWrapped = true;
    const hostHandler = () => window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.aexusVscode;

    function encodeBytes(val, seen) {{
      if (val === null || val === undefined) return val;
      if (typeof val === "bigint") return Number(val);
      if (typeof val !== "object") return val;
      const bytes = ArrayBuffer.isView(val)
        ? new Uint8Array(val.buffer, val.byteOffset, val.byteLength)
        : (val instanceof ArrayBuffer ? new Uint8Array(val) : null);
      if (bytes) {{
        let binary = "";
        for (let off = 0; off < bytes.length; off += 0x8000) {{
          binary += String.fromCharCode.apply(null, bytes.subarray(off, off + 0x8000));
        }}
        return {{ __aexusU8B64: btoa(binary) }};
      }}
      const visited = seen || new WeakSet();
      if (visited.has(val)) return undefined;
      visited.add(val);
      try {{
        if (typeof val.toJSON === "function") {{
          try {{
            return encodeBytes(val.toJSON(), visited);
          }} catch (_) {{}}
        }}
        if (val instanceof Error) {{
          const errOut = {{ name: val.name, message: val.message, stack: val.stack }};
          for (const k of Object.keys(val)) errOut[k] = encodeBytes(val[k], visited);
          return errOut;
        }}
        if (Array.isArray(val)) {{
          let changed = false;
          const out = new Array(val.length);
          for (let i = 0; i < val.length; i++) {{
            const next = encodeBytes(val[i], visited);
            if (next !== val[i]) changed = true;
            out[i] = next;
          }}
          return changed ? out : val;
        }}
        let changed = false;
        const out = {{}};
        for (const k of Object.keys(val)) {{
          const next = encodeBytes(val[k], visited);
          if (next !== val[k]) changed = true;
          out[k] = next;
        }}
        return changed ? out : val;
      }} finally {{
        visited.delete(val);
      }}
    }}

    function reviveU8(val) {{
      if (!val || typeof val !== "object") return val;
      if (typeof val.__aexusU8B64 === "string") {{
        const bin = atob(val.__aexusU8B64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        return arr;
      }}
      if (Array.isArray(val)) {{
        for (let i = 0; i < val.length; i++) val[i] = reviveU8(val[i]);
        return val;
      }}
      for (const k of Object.keys(val)) val[k] = reviveU8(val[k]);
      return val;
    }}

    const api = Object.freeze({{
      postMessage(message) {{
        const h = hostHandler();
        if (!h) return;
        try {{
          const encoded = encodeBytes(message);
          h.postMessage(origJsonStringify({{
            type: "postMessage",
            payload: {{ __aexusFifoSeq: ++fifoSeq, __aexusPayload: encoded }},
          }}));
        }} catch (_) {{}}
      }},
      getState() {{
        return persistedState;
      }},
      setState(newState) {{
        persistedState = newState;
        const h = hostHandler();
        if (h) {{
          try {{
            const payload = newState === undefined ? null : encodeBytes(newState);
            h.postMessage(origJsonStringify({{ type: "setState", payload }}));
          }} catch (_) {{}}
        }}
        return newState;
      }},
    }});

    if (typeof window.acquireVsCodeApi !== "function") {{
      Object.defineProperty(window, "acquireVsCodeApi", {{
        value: function acquireVsCodeApi() {{
          if (acquired) {{
            throw new Error("An instance of the VS Code API has already been acquired");
          }}
          acquired = true;
          return api;
        }},
        // VS Code exposes a writable global. Antigravity wraps it to share one
        // acquired API between its connection watcher and its iframe bridge.
        writable: true,
        configurable: true,
      }});
    }}

    const deliverHostMessage = (jsonStr) => {{
      try {{
        const parsed = typeof jsonStr === "string" ? JSON.parse(jsonStr) : jsonStr;
        const data = reviveU8(parsed);
        const origin = window.location && window.location.origin;
        const targetOrigin = (origin && /^https?:\/\//i.test(origin)) ? origin : "*";
        // Use WebKit's message delivery so the extension receives a browser-issued event.
        window.postMessage(data, targetOrigin);
      }} catch (_) {{}}
    }};
    deliverHostMessage.__u8Wrapped = true;
    window.__aexusDeliverHostMessage = deliverHostMessage;
    window.__aexusDispatchMessage = deliverHostMessage;
    window.__aexusSetPersistedState = (jsonStr) => {{
      try {{
        persistedState = jsonStr === undefined ? undefined : (typeof jsonStr === "string" ? JSON.parse(jsonStr) : jsonStr);
      }} catch (_) {{}}
    }};

    {composer_helper_js}
  }}

  window.__aexusApplyTheme(currentThemeKind, currentCssVars);
}})();"#,
        base_css_lit = base_css_lit,
        initial_state_expr = initial_state_expr,
        composer_helper_js = COMPOSER_INSERT_HELPER_JS,
        theme_kind_lit = theme_kind_lit,
        css_vars_json = css_vars_json,
    )
}

const COMPOSER_INSERT_HELPER_JS: &str = r#"window.__aexusInsertComposerText = (rawText) => {
    const text = String(rawText ?? "");
    if (!text.trim()) return false;
    const candidates = [];
    const collect = (root) => {
      if (!root || !root.querySelectorAll) return;
      const selector = 'textarea:not([disabled]):not([readonly]), [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]:not([aria-disabled="true"]), input[type="text"]:not([disabled]):not([readonly])';
      for (const el of root.querySelectorAll(selector)) {
        const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        const st = win.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) continue;
        candidates.push(el);
      }
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) collect(el.shadowRoot);
        if (el.tagName === "IFRAME") {
          try {
            if (el.contentDocument) collect(el.contentDocument);
          } catch (_) {}
        }
      }
    };
    collect(document);
    if (candidates.length === 0) return false;
    const score = (el) => {
      let s = 0;
      const doc = el.ownerDocument || document;
      if (doc.activeElement === el) s += 1000;
      if (el.tagName === "TEXTAREA") s += 400;
      else if (el.isContentEditable || el.getAttribute("contenteditable") === "true" || el.getAttribute("contenteditable") === "plaintext-only") s += 350;
      else if (el.getAttribute("role") === "textbox") s += 300;
      const hint = ((el.placeholder || "") + " " + (el.getAttribute("aria-label") || "") + " " + (el.className || "")).toLowerCase();
      if (/search|filter|find/.test(hint)) s -= 500;
      if (/ask|message|prompt|chat|follow|reply|composer|input/.test(hint)) s += 200;
      const rect = el.getBoundingClientRect();
      s += Math.min(200, Math.max(0, rect.top * 0.2));
      return s;
    };
    candidates.sort((a, b) => score(b) - score(a));
    const target = candidates[0];
    const doc = target.ownerDocument || document;
    const win = doc.defaultView || window;
    target.focus();
    if (target.tagName === "TEXTAREA" || target.tagName === "INPUT") {
      const cur = target.value || "";
      const start = typeof target.selectionStart === "number" ? target.selectionStart : cur.length;
      const end = typeof target.selectionEnd === "number" ? target.selectionEnd : cur.length;
      const before = cur.slice(0, start);
      const after = cur.slice(end);
      const sep = before.length > 0 && !/\s$/.test(before) ? "\n" : "";
      const ins = sep + text;
      const nextVal = before + ins + after;
      const proto = target.tagName === "TEXTAREA" ? win.HTMLTextAreaElement?.prototype : win.HTMLInputElement?.prototype;
      const setter = proto && Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(target, nextVal);
      else target.value = nextVal;
      const caret = before.length + ins.length;
      try { target.setSelectionRange(caret, caret); } catch (_) {}
      target.dispatchEvent(new win.InputEvent("input", { bubbles: true, cancelable: false, inputType: "insertText", data: ins }));
      return true;
    }
    const curText = target.textContent || "";
    const sep = curText.length > 0 && !/\s$/.test(curText) ? "\n" : "";
    const ins = sep + text;
    const sel = win.getSelection ? win.getSelection() : null;
    if (sel && (!sel.rangeCount || !target.contains(sel.anchorNode))) {
      const range = doc.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    let inserted = false;
    try {
      inserted = Boolean(doc.execCommand && doc.execCommand("insertText", false, ins));
    } catch (_) {}
    if (!inserted) {
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        range.deleteContents();
        const node = doc.createTextNode(ins);
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      } else {
        target.textContent = curText + ins;
      }
      target.dispatchEvent(new win.InputEvent("input", { bubbles: true, cancelable: false, inputType: "insertText", data: ins }));
    }
    return true;
  };"#;

/// Builds the JS expression that delivers a JSON message payload to the WebView.
pub fn build_deliver_message_js(payload_json: &str) -> String {
    let escaped = escape_js_string_literal(payload_json);
    format!("window.__aexusDeliverHostMessage && window.__aexusDeliverHostMessage({escaped});")
}

/// Builds the JS expression that inserts non-submitting composer text into the active WebView.
pub fn build_insert_composer_text_js(text: &str) -> String {
    let escaped = escape_js_string_literal(text);
    format!("window.__aexusInsertComposerText && window.__aexusInsertComposerText({escaped});")
}

/// Builds the JS expression that pushes a live theme update without reloading the WebView.
pub fn build_apply_theme_js(tokens: &ThemeTokens, kind: ThemeKind) -> String {
    let (_, theme_kind_str) = theme_class_and_kind(kind);
    let css_vars = theme_css_vars(tokens, kind);
    let css_vars_json = serde_json::to_string(&css_vars).unwrap_or_else(|_| "{}".to_string());
    let kind_lit =
        serde_json::to_string(theme_kind_str).unwrap_or_else(|_| "\"vscode-dark\"".to_string());
    format!("window.__aexusApplyTheme && window.__aexusApplyTheme({kind_lit}, {css_vars_json});")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_rgb_hex(hex: &str) -> ColorRgba {
        let stripped = hex.trim().trim_start_matches('#');
        assert_eq!(stripped.len(), 6, "expected 6-digit #RRGGBB, got {hex}");
        let rgb = u32::from_str_radix(stripped, 16).expect("valid hex RGB");
        ColorRgba::from_rgb(rgb)
    }

    #[test]
    fn theme_css_vars_generates_over_350_properties_for_dark_and_light() {
        let dark = theme_css_vars(&ThemeTokens::dark(), ThemeKind::Dark);
        let light = theme_css_vars(&ThemeTokens::light(), ThemeKind::Light);
        assert!(
            dark.len() >= 350,
            "expected >= 350 CSS variables, got {}",
            dark.len()
        );
        assert_eq!(dark.len(), light.len());
        assert_eq!(
            dark.keys().collect::<Vec<_>>(),
            light.keys().collect::<Vec<_>>()
        );
        assert_eq!(
            dark.get("--vscode-editor-background").map(String::as_str),
            Some("#1F1F1F")
        );
        assert_eq!(
            light.get("--vscode-editor-background").map(String::as_str),
            Some("#FFFFFF")
        );
        assert_eq!(
            dark.get("--vscode-foreground").map(String::as_str),
            Some("#CCCCCC")
        );
        assert_eq!(
            light.get("--vscode-foreground").map(String::as_str),
            Some("#3B3B3B")
        );
        assert!(dark.keys().all(|k| k.starts_with("--vscode-")));
        assert!(dark.values().all(|v| !v.trim().is_empty()));
        assert!(light.values().all(|v| !v.trim().is_empty()));
    }

    #[test]
    fn theme_css_vars_fixes_critical_vscode_modern_mismatches_and_blue_contrast() {
        let dark = theme_css_vars(&ThemeTokens::dark(), ThemeKind::Dark);
        let light = theme_css_vars(&ThemeTokens::light(), ThemeKind::Light);

        // Badges must match official VS Code Modern neutral grey, never #0078D4 blue.
        assert_eq!(
            dark.get("--vscode-badge-background").map(String::as_str),
            Some("#616161")
        );
        assert_eq!(
            dark.get("--vscode-badge-foreground").map(String::as_str),
            Some("#F8F8F8")
        );
        assert_eq!(
            light.get("--vscode-badge-background").map(String::as_str),
            Some("#C4C4C4")
        );
        assert_eq!(
            light.get("--vscode-badge-foreground").map(String::as_str),
            Some("#3B3B3B")
        );
        assert_eq!(
            dark.get("--vscode-activityBarBadge-background")
                .map(String::as_str),
            Some("#0078D4")
        );
        assert_eq!(
            light
                .get("--vscode-activityBarBadge-background")
                .map(String::as_str),
            Some("#005FB8")
        );

        // Links, inline code preformat, code blocks, quotes, description & menus.
        assert_eq!(
            dark.get("--vscode-textLink-foreground").map(String::as_str),
            Some("#4DAAFC")
        );
        assert_eq!(
            dark.get("--vscode-textLink-activeForeground")
                .map(String::as_str),
            Some("#6BCEFF")
        );
        assert_eq!(
            light
                .get("--vscode-textLink-foreground")
                .map(String::as_str),
            Some("#005FB8")
        );
        assert_eq!(
            light
                .get("--vscode-textLink-activeForeground")
                .map(String::as_str),
            Some("#004E98")
        );
        assert_eq!(
            dark.get("--vscode-textPreformat-foreground")
                .map(String::as_str),
            Some("#D0D0D0")
        );
        assert_eq!(
            dark.get("--vscode-textPreformat-background")
                .map(String::as_str),
            Some("#3C3C3C")
        );
        assert_eq!(
            light
                .get("--vscode-textPreformat-foreground")
                .map(String::as_str),
            Some("#3B3B3B")
        );
        assert_eq!(
            light
                .get("--vscode-textPreformat-background")
                .map(String::as_str),
            Some("rgba(0, 0, 0, 0.08)")
        );
        assert_eq!(
            dark.get("--vscode-textCodeBlock-background")
                .map(String::as_str),
            Some("#2B2B2B")
        );
        assert_eq!(
            light
                .get("--vscode-textCodeBlock-background")
                .map(String::as_str),
            Some("#F8F8F8")
        );
        assert_eq!(
            dark.get("--vscode-descriptionForeground")
                .map(String::as_str),
            Some("#9D9D9D")
        );
        assert_eq!(
            light
                .get("--vscode-descriptionForeground")
                .map(String::as_str),
            Some("#616161")
        );
        assert_eq!(
            dark.get("--vscode-menu-selectionBackground")
                .map(String::as_str),
            Some("#0078D4")
        );
        assert_eq!(
            light
                .get("--vscode-menu-selectionBackground")
                .map(String::as_str),
            Some("#005FB8")
        );
        assert_eq!(
            dark.get("--vscode-chat-slashCommandForeground")
                .map(String::as_str),
            Some("#85B6FF")
        );
        assert_eq!(
            light
                .get("--vscode-chat-slashCommandForeground")
                .map(String::as_str),
            Some("#1F4E96")
        );

        // All 16 ANSI terminal colors (including BrightBlack..BrightWhite) must be present.
        for suffix in [
            "ansiBlack",
            "ansiRed",
            "ansiGreen",
            "ansiYellow",
            "ansiBlue",
            "ansiMagenta",
            "ansiCyan",
            "ansiWhite",
            "ansiBrightBlack",
            "ansiBrightRed",
            "ansiBrightGreen",
            "ansiBrightYellow",
            "ansiBrightBlue",
            "ansiBrightMagenta",
            "ansiBrightCyan",
            "ansiBrightWhite",
        ] {
            let key = format!("--vscode-terminal-{suffix}");
            assert!(dark.contains_key(&key), "missing dark {key}");
            assert!(light.contains_key(&key), "missing light {key}");
        }

        // WCAG >= 4.5:1 contrast verification for links, badges, slash commands & terminal blues.
        let dark_bg = parse_rgb_hex(dark["--vscode-editor-background"].as_str());
        let light_bg = parse_rgb_hex(light["--vscode-editor-background"].as_str());
        for key in [
            "--vscode-textLink-foreground",
            "--vscode-textLink-activeForeground",
            "--vscode-list-highlightForeground",
            "--vscode-charts-blue",
            "--vscode-chat-slashCommandForeground",
            "--vscode-terminal-ansiBlue",
            "--vscode-terminal-ansiBrightBlue",
        ] {
            let d_fg = parse_rgb_hex(dark[key].as_str());
            let l_fg = parse_rgb_hex(light[key].as_str());
            assert!(
                d_fg.contrast_ratio(dark_bg) >= 4.5,
                "dark {key} ({}) contrast {:.2} < 4.5 on #1F1F1F",
                dark[key],
                d_fg.contrast_ratio(dark_bg)
            );
            assert!(
                l_fg.contrast_ratio(light_bg) >= 4.5,
                "light {key} ({}) contrast {:.2} < 4.5 on #FFFFFF",
                light[key],
                l_fg.contrast_ratio(light_bg)
            );
        }

        let dark_badge_bg = parse_rgb_hex(dark["--vscode-badge-background"].as_str());
        let dark_badge_fg = parse_rgb_hex(dark["--vscode-badge-foreground"].as_str());
        assert!(dark_badge_fg.contrast_ratio(dark_badge_bg) >= 5.5);

        let light_badge_bg = parse_rgb_hex(light["--vscode-badge-background"].as_str());
        let light_badge_fg = parse_rgb_hex(light["--vscode-badge-foreground"].as_str());
        assert!(light_badge_fg.contrast_ratio(light_badge_bg) >= 5.5);
    }

    #[test]
    fn bootstrap_script_contains_base_stylesheet_iframe_sync_and_acquire_api() {
        let script = build_bootstrap_script(&ThemeTokens::dark(), ThemeKind::Dark, None);
        assert!(script.contains("acquireVsCodeApi"));
        assert!(script.contains("window.webkit.messageHandlers.aexusVscode"));
        assert!(script.contains("window.__aexusDeliverHostMessage"));
        assert!(script.contains("window.__aexusApplyTheme"));
        assert!(script.contains("vscode-dark"));
        assert!(script.contains("--vscode-editor-background"));
        assert!(script.contains("aexus-vscode-base"));
        assert!(script.contains(":where(a,a code){color:var(--vscode-textLink-foreground)"));
        assert!(script.contains("-webkit-font-smoothing:antialiased"));
        assert!(script.contains("[role='button']:not([aria-disabled='true'])"));
        assert!(script.contains("window === window.top"));
        assert!(script.contains("MutationObserver"));
        assert!(script.contains("syncIframeTheme"));
    }

    #[test]
    fn deliver_message_js_escapes_special_characters() {
        let js = build_deliver_message_js("{\"text\":\"a</script>\u{2028}\u{2029}\"}");
        assert!(!js.contains("</script>"));
        assert!(!js.contains('\u{2028}'));
        assert!(!js.contains('\u{2029}'));
        assert!(js.starts_with("window.__aexusDeliverHostMessage"));
    }

    #[test]
    fn bootstrap_script_embeds_persisted_state_and_binary_fifo_bridge() {
        let state = r#"{"draft":"</script>hello","scroll":42}"#;
        let script = build_bootstrap_script(&ThemeTokens::dark(), ThemeKind::Dark, Some(state));
        assert!(!script.contains("</script>"));
        assert!(script.contains("JSON.parse("));
        assert!(script.contains("__aexusU8B64"));
        assert!(script.contains("__aexusFifoSeq"));
        assert!(script.contains("__u8Wrapped = true"));

        let invalid =
            build_bootstrap_script(&ThemeTokens::dark(), ThemeKind::Dark, Some("{broken"));
        assert!(invalid.contains("let persistedState = undefined;"));
    }

    #[test]
    fn composer_insert_helper_has_valid_js_escaping_and_zero_submit() {
        assert!(COMPOSER_INSERT_HELPER_JS.contains(r#"!/\s$/.test(before) ? "\n" : """#));
        assert!(COMPOSER_INSERT_HELPER_JS.contains(r#"!/\s$/.test(curText) ? "\n" : """#));
        assert!(!COMPOSER_INSERT_HELPER_JS.contains("?\n"));
        assert!(!COMPOSER_INSERT_HELPER_JS.contains("? \"\n"));
        assert!(!COMPOSER_INSERT_HELPER_JS.contains("requestSubmit"));
        assert!(!COMPOSER_INSERT_HELPER_JS.contains("Enter"));

        let script = build_bootstrap_script(&ThemeTokens::dark(), ThemeKind::Dark, None);
        assert!(script.contains("window.__aexusInsertComposerText ="));

        let call_js = build_insert_composer_text_js("line1\n</script>\u{2028}line2");
        assert!(call_js.starts_with("window.__aexusInsertComposerText"));
        assert!(!call_js.contains("</script>"));
        assert!(!call_js.contains('\n'));
        assert!(!call_js.contains('\u{2028}'));
    }
}
