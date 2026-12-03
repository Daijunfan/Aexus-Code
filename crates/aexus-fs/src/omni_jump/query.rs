//! OmniJump query prefix & `file:line[:col]` parser.

/// Explicit OmniJump mode/prefix parsed from the user's input box.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OmniPrefix {
    /// Unprefixed Quick Open / Omni-Jump across files, sessions, hosts, workspaces, terminals.
    All,
    /// `>` Command Palette mode (commands only).
    Commands,
    /// `:line[:col]` Go to Line in the currently active editor.
    GoToLine,
    /// `@` AI Agent Sessions (`adeOmniJump.ts` parity).
    Sessions,
    /// `$` SSH Cloud Hosts (`adeOmniJump.ts` parity).
    Hosts,
    /// `~` Workspace Folders & Git Worktrees (`adeOmniJump.ts` parity).
    Workspaces,
    /// `%` Active Integrated Terminals.
    Terminals,
    /// `/` Open & Workspace Files (`adeOmniJump.ts` parity).
    Files,
    /// `#` Surfaces & Symbols.
    Surfaces,
}

/// Structured query parsed from raw OmniJump input, supporting prefixes (`>`, `:`, `@`, `$`, `~`, `/`, `#`)
/// as well as VS Code `file:line[:column]` jump coordinates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedOmniQuery {
    pub prefix: OmniPrefix,
    /// Effective fuzzy search needle with prefix and trailing `:line[:col]` stripped.
    pub filter_text: String,
    /// Optional 1-based line target parsed from `:42` or `file.rs:42` or `file.rs:42:10`.
    pub target_line: Option<usize>,
    /// Optional 1-based column target parsed from `:42:10` or `file.rs:42:10`.
    pub target_column: Option<usize>,
}

/// Parses a raw OmniJump input string into its [`OmniPrefix`], fuzzy filter needle,
/// and optional 1-based `line` / `column` jump targets.
pub fn parse_omni_query(raw: &str) -> ParsedOmniQuery {
    let trimmed = raw.trim_start();
    if trimmed.is_empty() {
        return ParsedOmniQuery {
            prefix: OmniPrefix::All,
            filter_text: String::new(),
            target_line: None,
            target_column: None,
        };
    }

    if let Some(rest) = trimmed.strip_prefix('>') {
        return ParsedOmniQuery {
            prefix: OmniPrefix::Commands,
            filter_text: rest.trim().to_owned(),
            target_line: None,
            target_column: None,
        };
    }

    if let Some(rest) = trimmed.strip_prefix(':') {
        let (line, col) = parse_line_col_digits(rest.trim());
        return ParsedOmniQuery {
            prefix: OmniPrefix::GoToLine,
            filter_text: rest.trim().to_owned(),
            target_line: line,
            target_column: col,
        };
    }

    if let Some(rest) = trimmed.strip_prefix('@') {
        return ParsedOmniQuery {
            prefix: OmniPrefix::Sessions,
            filter_text: rest.trim().to_owned(),
            target_line: None,
            target_column: None,
        };
    }

    if let Some(rest) = trimmed.strip_prefix('$') {
        return ParsedOmniQuery {
            prefix: OmniPrefix::Hosts,
            filter_text: rest.trim().to_owned(),
            target_line: None,
            target_column: None,
        };
    }

    if let Some(rest) = trimmed.strip_prefix('~') {
        return ParsedOmniQuery {
            prefix: OmniPrefix::Workspaces,
            filter_text: rest.trim().to_owned(),
            target_line: None,
            target_column: None,
        };
    }

    if let Some(rest) = trimmed.strip_prefix('%') {
        return ParsedOmniQuery {
            prefix: OmniPrefix::Terminals,
            filter_text: rest.trim().to_owned(),
            target_line: None,
            target_column: None,
        };
    }

    if let Some(rest) = trimmed.strip_prefix('#') {
        return ParsedOmniQuery {
            prefix: OmniPrefix::Surfaces,
            filter_text: rest.trim().to_owned(),
            target_line: None,
            target_column: None,
        };
    }

    if let Some(rest) = trimmed.strip_prefix('/') {
        let (file_part, line, col) = split_trailing_line_col(rest.trim());
        return ParsedOmniQuery {
            prefix: OmniPrefix::Files,
            filter_text: file_part.to_owned(),
            target_line: line,
            target_column: col,
        };
    }

    let (file_part, line, col) = split_trailing_line_col(trimmed.trim_end());
    ParsedOmniQuery {
        prefix: OmniPrefix::All,
        filter_text: file_part.to_owned(),
        target_line: line,
        target_column: col,
    }
}

fn parse_line_col_digits(spec: &str) -> (Option<usize>, Option<usize>) {
    if spec.is_empty() {
        return (None, None);
    }
    if let Some((l_str, c_str)) = spec.split_once(':') {
        let line = l_str.trim().parse::<usize>().ok().filter(|&n| n >= 1);
        let col = if c_str.trim().is_empty() {
            None
        } else {
            c_str.trim().parse::<usize>().ok().filter(|&n| n >= 1)
        };
        if line.is_some() {
            return (line, col);
        }
    }
    let line = spec.parse::<usize>().ok().filter(|&n| n >= 1);
    (line, None)
}

/// Splits `path/to/file.rs:128` or `file.rs:128:9` or `file.rs:` (while user is typing line number)
/// without breaking Windows drive letters like `C:/foo.rs`.
fn split_trailing_line_col(input: &str) -> (&str, Option<usize>, Option<usize>) {
    // Check `file:line:col` first
    if let Some((before_col, col_part)) = input.rsplit_once(':')
        && !before_col.is_empty()
        && let Some((file_part, line_part)) = before_col.rsplit_once(':')
        && !file_part.is_empty()
        && !is_bare_drive_letter(file_part)
        && let Ok(line) = line_part.parse::<usize>()
        && line >= 1
    {
        if col_part.is_empty() {
            return (file_part, Some(line), None);
        }
        if let Ok(col) = col_part.parse::<usize>()
            && col >= 1
        {
            return (file_part, Some(line), Some(col));
        }
    }

    // Check `file:line` or `file:`
    if let Some((file_part, line_part)) = input.rsplit_once(':')
        && !file_part.is_empty()
        && !is_bare_drive_letter(file_part)
    {
        if line_part.is_empty() {
            return (file_part, None, None);
        }
        if let Ok(line) = line_part.parse::<usize>()
            && line >= 1
        {
            return (file_part, Some(line), None);
        }
    }

    (input, None, None)
}

#[inline]
fn is_bare_drive_letter(s: &str) -> bool {
    s.len() == 1 && s.as_bytes()[0].is_ascii_alphabetic()
}
