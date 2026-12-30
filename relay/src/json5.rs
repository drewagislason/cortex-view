// Copyright (c) 2026 Drew Gislason

//! JSON5 input support.
//!
//! The API accepts request bodies written in JSON5, a superset of JSON that allows
//! `//` and `/* */` comments, unquoted object keys, single-quoted strings, trailing
//! commas, and numbers such as `0x10`, `.5`, `+1` or `Infinity`.
//!
//! Rather than depend on a separate JSON5 crate, this module rewrites a JSON5 text into
//! strict JSON ([`to_json`]) and then lets `serde_json` do the real parsing. The
//! rewrite is a single left-to-right scan, like a small C lexer: it copies strings and
//! punctuation through, drops comments, quotes bare keys and rewrites JSON5 numbers.
//!
//! Non-finite numbers (`Infinity`, `-Infinity`, `NaN`) are rewritten as bare words that
//! strict JSON rejects, so the caller reports them as an invalid body, as the API requires.

/// Converts JSON5 text to strict JSON text.
///
/// The result is not guaranteed to be valid JSON; the caller parses it with a JSON parser
/// and reports any error. Strict JSON passes through unchanged except for whitespace.
///
/// # Examples
///
/// ```
/// use cortex_view_relay::json5::to_json;
///
/// let json = to_json("{kind: 'planet', pos: {x: 0x10, y: .5,}, /* c */ }");
/// let v: serde_json::Value = serde_json::from_str(&json).unwrap();
/// assert_eq!(v["pos"]["x"], 16.0);
/// assert_eq!(v["kind"], "planet");
/// ```
pub fn to_json(src: &str) -> String {
    let c: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len() + 16);
    let mut i = 0;
    // Position in `out` of the last comma that may be a trailing comma, if nothing but
    // whitespace and comments followed it so far.
    let mut pending_comma: Option<usize> = None;

    while i < c.len() {
        let ch = c[i];

        // whitespace (JSON5 also allows a few Unicode spaces)
        if ch.is_whitespace() || ch == '\u{feff}' {
            out.push(ch);
            i += 1;
            continue;
        }

        // comments
        if ch == '/' && i + 1 < c.len() && c[i + 1] == '/' {
            while i < c.len() && c[i] != '\n' {
                i += 1;
            }
            out.push(' ');
            continue;
        }
        if ch == '/' && i + 1 < c.len() && c[i + 1] == '*' {
            i += 2;
            while i + 1 < c.len() && !(c[i] == '*' && c[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(c.len());
            out.push(' ');
            continue;
        }

        // a trailing comma right before } or ]
        if (ch == '}' || ch == ']')
            && let Some(p) = pending_comma
        {
            out.replace_range(p..p + 1, " ");
        }
        pending_comma = None;

        // strings
        if ch == '\'' || ch == '"' {
            i = copy_string(&c, i, &mut out);
            continue;
        }

        // unquoted key: identifier chars followed (after spaces) by ':'
        if is_ident_start(ch) {
            let start = i;
            while i < c.len() && is_ident_part(c[i]) {
                i += 1;
            }
            let word: String = c[start..i].iter().collect();
            let mut j = i;
            while j < c.len() && (c[j].is_whitespace() || c[j] == '/') {
                // skip spaces and comments between a key and its colon
                if c[j] == '/' {
                    break;
                }
                j += 1;
            }
            if j < c.len() && c[j] == ':' && !matches!(word.as_str(), "true" | "false" | "null") {
                out.push_str(&serde_json::Value::String(word).to_string());
            } else {
                match word.as_str() {
                    "Infinity" | "NaN" => out.push_str("nonfinite"),
                    _ => out.push_str(&word),
                }
            }
            continue;
        }

        // numbers
        if ch.is_ascii_digit() || ch == '.' || ch == '+' || ch == '-' {
            let start = i;
            i += 1;
            while i < c.len()
                && (c[i].is_ascii_alphanumeric() || c[i] == '.' || c[i] == '+' || c[i] == '-')
            {
                // stop a sign that is not part of an exponent: "1-2" cannot occur in JSON
                i += 1;
            }
            let tok: String = c[start..i].iter().collect();
            out.push_str(&rewrite_number(&tok));
            continue;
        }

        if ch == ',' {
            pending_comma = Some(out.len());
        }
        out.push(ch);
        i += 1;
    }
    out
}

/// Copies the string starting at `c[i]` (a quote) to `out` as a double-quoted JSON string.
/// Returns the index just past the closing quote.
fn copy_string(c: &[char], mut i: usize, out: &mut String) -> usize {
    let quote = c[i];
    let mut s = String::new();
    i += 1;
    while i < c.len() && c[i] != quote {
        if c[i] == '\\' && i + 1 < c.len() {
            let n = c[i + 1];
            match n {
                '\n' => {} // JSON5 line continuation
                '\r' => {
                    if i + 2 < c.len() && c[i + 2] == '\n' {
                        i += 1;
                    }
                }
                '\'' => s.push('\''),
                '"' => s.push('"'),
                'x' if i + 3 < c.len() => {
                    let hex: String = c[i + 2..i + 4].iter().collect();
                    if let Ok(v) = u32::from_str_radix(&hex, 16) {
                        push_char(&mut s, v);
                        i += 2;
                    } else {
                        s.push('x');
                    }
                }
                'v' => s.push('\u{0b}'),
                '0' if !(i + 2 < c.len() && c[i + 2].is_ascii_digit()) => s.push('\0'),
                other => {
                    s.push('\\');
                    s.push(other);
                    // keep \\uXXXX digits as they are
                }
            }
            i += 2;
            continue;
        }
        s.push(c[i]);
        i += 1;
    }
    // s holds JSON escapes already (\\\\n etc.) except for quotes we normalized; rebuild safely
    out.push('"');
    out.push_str(&escape_json_body(&s));
    out.push('"');
    if i < c.len() {
        i += 1; // closing quote
    }
    i
}

fn push_char(s: &mut String, v: u32) {
    if let Some(ch) = char::from_u32(v) {
        s.push(ch);
    }
}

/// Escapes a string body for JSON, keeping escape sequences that are already valid.
fn escape_json_body(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => {
                out.push('\\');
                if let Some(n) = chars.next() {
                    if n == '\'' {
                        out.push('\'');
                    } else {
                        out.push(n);
                    }
                }
            }
            '"' => out.push_str("\\\""),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn is_ident_start(ch: char) -> bool {
    ch.is_alphabetic() || ch == '_' || ch == '$'
}

fn is_ident_part(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '$'
}

/// Rewrites one JSON5 number token as strict JSON.
fn rewrite_number(tok: &str) -> String {
    let (sign, rest) = match tok.strip_prefix('+') {
        Some(r) => ("", r),
        None => match tok.strip_prefix('-') {
            Some(r) => ("-", r),
            None => ("", tok),
        },
    };
    if rest == "Infinity" || rest == "NaN" {
        return "nonfinite".to_string();
    }
    if let Some(hex) = rest.strip_prefix("0x").or_else(|| rest.strip_prefix("0X")) {
        return match u128::from_str_radix(hex, 16) {
            Ok(v) => format!("{sign}{v}"),
            Err(_) => tok.to_string(),
        };
    }
    let mut body = rest.to_string();
    if body.starts_with('.') {
        body.insert(0, '0');
    }
    if body.ends_with('.') {
        body.push('0');
    }
    // ".e3" oddities are left for the JSON parser to reject
    format!("{sign}{body}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(s: &str) -> serde_json::Value {
        serde_json::from_str(&to_json(s)).unwrap()
    }

    #[test]
    fn strict_json_passes_through() {
        let v = parse(r#"{"a":[1,2.5,-3e2,"x\"y",true,null],"b":{}}"#);
        assert_eq!(v["a"][3], "x\"y");
    }

    #[test]
    fn json5_features() {
        let v = parse(
            "{
            // comment
            kind: 'planet',            /* single quotes, unquoted keys */
            name: \"JSON5 test\",
            pos: { x: 0x10, y: .5, z: +1, },   // hex, leading dot, plus sign, trailing comma
        }",
        );
        assert_eq!(v["pos"]["x"], 16.0);
        assert_eq!(v["pos"]["y"], 0.5);
        assert_eq!(v["pos"]["z"], 1.0);
        assert_eq!(v["kind"], "planet");
    }

    #[test]
    fn quotes_inside_strings_survive() {
        let v = parse(r#"{a: 'it\'s "q"', b: "it's", c: 'x//y /* z */', d: 'back\\\\'}"#);
        assert_eq!(v["a"], "it's \"q\"");
        assert_eq!(v["b"], "it's");
        assert_eq!(v["c"], "x//y /* z */");
        assert_eq!(v["d"], "back\\\\");
    }

    #[test]
    fn trailing_comma_in_arrays_and_comment_after_comma() {
        let v = parse("[1, 2, /* c */ ]");
        assert_eq!(v[1], 2);
        let v = parse("[1,]");
        assert_eq!(v.as_array().unwrap().len(), 2 - 1);
    }

    #[test]
    fn nonfinite_is_rejected() {
        assert!(serde_json::from_str::<serde_json::Value>(&to_json("{x: Infinity}")).is_err());
        assert!(serde_json::from_str::<serde_json::Value>(&to_json("{x: -NaN}")).is_err());
    }
}
