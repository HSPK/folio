use super::{ApiError, AppState, Work, frontmatter, markdown, routes::blocking};
use axum::{
    Json,
    extract::{Extension, Query},
};
use pulldown_cmark::{Event, LinkType, Options, Parser, Tag};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeSet, ops::Range, sync::Arc};

pub(super) fn targets(path: &str, source: &str) -> BTreeSet<String> {
    Parser::new_ext(frontmatter::body(source), Options::all())
        .filter_map(|event| match event {
            Event::Start(Tag::Link {
                dest_url,
                link_type,
                ..
            }) => markdown::local_reference(
                path,
                &dest_url,
                false,
                matches!(link_type, LinkType::WikiLink { .. }),
            ),
            _ => None,
        })
        .collect()
}

#[derive(Clone)]
struct LinkSpan {
    range: Range<usize>,
    destination: String,
    wiki: bool,
    image: bool,
    definition: bool,
    html: bool,
}

fn spans(source: &str) -> Vec<LinkSpan> {
    let body = frontmatter::body(source);
    let offset = source.len() - body.len();
    let parser = Parser::new_ext(body, Options::all());
    let mut spans = parser
        .reference_definitions()
        .iter()
        .map(|(_, definition)| LinkSpan {
            range: definition.span.start + offset..definition.span.end + offset,
            destination: definition.dest.to_string(),
            wiki: false,
            image: false,
            definition: true,
            html: false,
        })
        .collect::<Vec<_>>();
    let prepared = markdown::image_source::prepare(body, Options::all());
    for (event, range) in prepared.offset_events() {
        if let Event::Html(text) | Event::InlineHtml(text) = &event {
            if let Some(image) = markdown::image_html::parse(text) {
                spans.push(LinkSpan {
                    range: range.start + offset..range.end + offset,
                    destination: image.src,
                    wiki: false,
                    image: true,
                    definition: false,
                    html: true,
                });
            }
            continue;
        }
        let (destination, link_type, image) = match event {
            Event::Start(Tag::Link {
                dest_url,
                link_type,
                ..
            }) => (dest_url, link_type, false),
            Event::Start(Tag::Image {
                dest_url,
                link_type,
                ..
            }) => (dest_url, link_type, true),
            _ => continue,
        };
        if !matches!(link_type, LinkType::Inline | LinkType::WikiLink { .. }) {
            continue;
        }
        spans.push(LinkSpan {
            range: range.start + offset..range.end + offset,
            destination: destination.into_string(),
            wiki: matches!(link_type, LinkType::WikiLink { .. }),
            image,
            definition: false,
            html: false,
        });
    }
    spans
}

fn destination_range(source: &str, link: &LinkSpan) -> Result<Range<usize>, ApiError> {
    let raw = &source[link.range.clone()];
    if link.html {
        let image = markdown::image_html::parse(raw).ok_or_else(|| {
            ApiError::bad_request("The image HTML needs a manual update before renaming.")
        })?;
        return Ok(
            link.range.start + image.source_range.start..link.range.start + image.source_range.end
        );
    }
    if link.wiki {
        let opening = raw
            .find("[[")
            .ok_or_else(|| ApiError::bad_request("Unsupported wiki link spelling."))?
            + 2;
        let tail = &raw[opening..];
        let end = tail
            .find('|')
            .or_else(|| tail.find("]]"))
            .ok_or_else(|| ApiError::bad_request("Incomplete wiki link."))?;
        return Ok(link.range.start + opening..link.range.start + opening + end);
    }
    let start = if link.definition {
        raw.find("]:").map(|position| position + 2)
    } else {
        raw.rfind("](").map(|position| position + 2)
    }
    .ok_or_else(|| {
        ApiError::bad_request("This link syntax cannot be safely renamed automatically.")
    })?;
    let start = start + raw[start..].len() - raw[start..].trim_start().len();
    let angle = raw.as_bytes().get(start) == Some(&b'<');
    let from = start + usize::from(angle);
    let mut end = from;
    let mut depth = 0;
    let mut escaped = false;
    for (index, character) in raw[from..].char_indices() {
        if escaped {
            escaped = false;
            end = from + index + character.len_utf8();
            continue;
        }
        if character == '\\' {
            escaped = true;
            end = from + index + 1;
            continue;
        }
        if angle && character == '>'
            || !angle && (character.is_whitespace() || character == ')' && depth == 0)
        {
            break;
        }
        if !angle && character == '(' {
            depth += 1;
        }
        if !angle && character == ')' {
            depth -= 1;
        }
        end = from + index + character.len_utf8();
    }
    let destination = &raw[from..end];
    let probe = format!(
        "[x]({}{destination}{})",
        if angle { "<" } else { "" },
        if angle { ">" } else { "" }
    );
    let parsed = Parser::new(&probe).find_map(|event| match event {
        Event::Start(Tag::Link { dest_url, .. }) => Some(dest_url.into_string()),
        _ => None,
    });
    if parsed.as_deref() != Some(&link.destination) {
        return Err(ApiError::bad_request(
            "This link spelling needs a manual update before renaming.",
        ));
    }
    Ok(link.range.start + from..link.range.start + end)
}

fn relative(from: &str, target: &str) -> String {
    let mut parent = from.split('/').collect::<Vec<_>>();
    parent.pop();
    let mut target = target.split('/').collect::<Vec<_>>();
    while !parent.is_empty() && !target.is_empty() && parent[0] == target[0] {
        parent.remove(0);
        target.remove(0);
    }
    std::iter::repeat_n("..", parent.len())
        .chain(target)
        .collect::<Vec<_>>()
        .join("/")
}

fn encode_link_path(path: &str, wiki: bool) -> String {
    if wiki {
        return path.to_owned();
    }
    const SAFE: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'/')
        .remove(b'.')
        .remove(b'-')
        .remove(b'_')
        .remove(b'~');
    percent_encoding::utf8_percent_encode(path, SAFE).to_string()
}

/// Rebase a relative link that escapes the workspace root so its depth stays accurate after moving folders.
fn rebase_external_relative(
    old_document: &str,
    new_document: &str,
    destination: &str,
    wiki: bool,
) -> Option<String> {
    let old_depth = old_document.matches('/').count();
    let new_depth = new_document.matches('/').count();
    if old_depth == new_depth
        || destination.is_empty()
        || destination.trim() != destination
        || destination.chars().any(char::is_control)
        || destination.starts_with(['#', '/', '\\'])
    {
        return None;
    }
    let first_part = destination.split(['/', '?', '#']).next().unwrap_or("");
    if first_part.contains(':') {
        return None;
    }
    let fragment = destination
        .split_once('#')
        .map(|(_, fragment)| format!("#{fragment}"))
        .unwrap_or_default();
    let without_fragment = destination.split('#').next().unwrap_or("");
    let query = without_fragment
        .split_once('?')
        .map(|(_, query)| format!("?{query}"))
        .unwrap_or_default();
    let raw_path = without_fragment.split('?').next().unwrap_or("");
    let decoded = if wiki {
        std::borrow::Cow::Borrowed(raw_path)
    } else {
        percent_encoding::percent_decode_str(raw_path)
            .decode_utf8()
            .ok()?
    };
    if decoded.contains(':') || decoded.chars().any(char::is_control) {
        return None;
    }
    let normalized = decoded.replace('\\', "/");
    if normalized.starts_with('/') {
        return None;
    }
    let mut inside = old_document.split('/').collect::<Vec<_>>();
    inside.pop();
    let mut above = 0usize;
    let mut outside = Vec::<&str>::new();
    for component in normalized.split('/') {
        match component {
            "" | "." => {}
            ".." => {
                if !outside.is_empty() {
                    outside.pop();
                } else if !inside.is_empty() {
                    inside.pop();
                } else {
                    above += 1;
                }
            }
            name => {
                if above > 0 {
                    outside.push(name);
                } else {
                    inside.push(name);
                }
            }
        }
    }
    if above == 0 {
        return None;
    }
    let mut rebased = std::iter::repeat_n("..", new_depth + above)
        .chain(outside)
        .collect::<Vec<_>>()
        .join("/");
    if normalized.ends_with('/') {
        rebased.push('/');
    }
    let path = encode_link_path(&rebased, wiki);
    Some(format!("{path}{query}{fragment}"))
}

pub(super) fn rewrite(
    source: &str,
    old_document: &str,
    new_document: &str,
    old: &str,
    new: &str,
) -> Result<String, ApiError> {
    let mut edits = Vec::new();
    let rebase = old_document.rsplit_once('/').map(|(parent, _)| parent)
        != new_document.rsplit_once('/').map(|(parent, _)| parent);
    let expected = spans(source)
        .into_iter()
        .filter_map(|link| {
            markdown::local_reference(old_document, &link.destination, link.image, link.wiki).map(
                |target| {
                    let target = if target == old || target.starts_with(&format!("{old}/")) {
                        format!("{new}{}", &target[old.len()..])
                    } else {
                        target
                    };
                    (target, link.image)
                },
            )
        })
        .collect::<BTreeSet<_>>();
    for link in spans(source) {
        let Some(target) =
            markdown::local_reference(old_document, &link.destination, link.image, link.wiki)
        else {
            if rebase {
                if let Some(rebased) = rebase_external_relative(
                    old_document,
                    new_document,
                    &link.destination,
                    link.wiki,
                ) {
                    if link.wiki
                        && (rebased.contains("[[")
                            || rebased.contains("]]")
                            || rebased.contains('|'))
                    {
                        return Err(ApiError::bad_request(
                            "Choose a name that can be represented safely by existing wiki links.",
                        ));
                    }
                    edits.push((
                        destination_range(source, &link)?,
                        if link.html {
                            markdown::image_html::escape_attribute(&rebased)
                        } else {
                            rebased
                        },
                    ));
                }
            }
            continue;
        };
        let moved = target == old || target.starts_with(&format!("{old}/"));
        if !moved && !rebase {
            continue;
        }
        if link.destination.starts_with('#') {
            continue;
        }
        let target = if moved {
            format!("{new}{}", &target[old.len()..])
        } else {
            target
        };
        let fragment = link
            .destination
            .split_once('#')
            .map(|(_, fragment)| format!("#{fragment}"))
            .unwrap_or_default();
        let query = link
            .destination
            .split('#')
            .next()
            .and_then(|value| value.split_once('?'))
            .map(|(_, query)| format!("?{query}"))
            .unwrap_or_default();
        let path = if link.destination.starts_with('/') {
            format!("/{target}")
        } else {
            relative(new_document, &target)
        };
        let path = encode_link_path(&path, link.wiki);
        if link.wiki && (path.contains("[[") || path.contains("]]") || path.contains('|')) {
            return Err(ApiError::bad_request(
                "Choose a name that can be represented safely by existing wiki links.",
            ));
        }
        let destination = format!("{path}{query}{fragment}");
        edits.push((
            destination_range(source, &link)?,
            if link.html {
                markdown::image_html::escape_attribute(&destination)
            } else {
                destination
            },
        ));
    }
    edits.sort_by_key(|edit| std::cmp::Reverse(edit.0.start));
    edits.dedup_by(|a, b| a.0 == b.0);
    let mut result = source.to_owned();
    let mut previous = source.len();
    for (range, replacement) in edits {
        if range.end > previous {
            return Err(ApiError::bad_request(
                "Overlapping link syntax needs a manual rename.",
            ));
        }
        previous = range.start;
        result.replace_range(range, &replacement);
    }
    let actual = spans(&result)
        .into_iter()
        .filter_map(|link| {
            markdown::local_reference(new_document, &link.destination, link.image, link.wiki)
                .map(|target| (target, link.image))
        })
        .collect::<BTreeSet<_>>();
    if actual != expected {
        return Err(ApiError::bad_request(
            "This Markdown link spelling needs a manual update before renaming.",
        ));
    }
    Ok(result)
}

#[derive(Deserialize)]
pub(super) struct BacklinksQuery {
    document: String,
}
#[derive(Serialize)]
pub(super) struct Backlink {
    id: Option<String>,
    path: String,
    title: Option<String>,
}

pub(super) async fn backlinks(
    Extension(state): Extension<Arc<AppState>>,
    Extension(work): Extension<Arc<Work>>,
    Query(query): Query<BacklinksQuery>,
) -> Result<Json<Vec<Backlink>>, ApiError> {
    blocking(state, work, move |state, work| {
        let path = state.document_path(&query.document)?;
        state.authorize(Some(&path), false)?;
        let files = if let Some(access) = &state.access {
            access.tree()?.files
        } else {
            state.root.tree()?.files
        };
        let mut result = Vec::new();
        for file in files {
            work.check()?;
            if file.path == path {
                continue;
            }
            let document = state.root.source_document(&file.path)?;
            if targets(&file.path, &document.content).contains(&path) {
                state.authorize(Some(&file.path), false)?;
                result.push(Backlink {
                    id: document.id,
                    path: file.path,
                    title: document.title,
                });
            }
        }
        Ok(result)
    })
    .await
    .map(Json)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn renamed_html_images_keep_layout_attributes_and_encoded_queries() {
        let source = "<img src=\"images/old.png?a=1&amp;b=2\" alt=\"Keep &amp; safe\" style=\"width:50%;display:block;margin-left:auto;margin-right:auto\">";
        let next = rewrite(
            source,
            "note.md",
            "docs/note.md",
            "images/old.png",
            "images/new name.png",
        )
        .unwrap();
        assert_eq!(
            next,
            source.replace("images/old.png", "../images/new%20name.png")
        );
        let mixed = format!("{source} ![Other](images/other.png) `<img src=\"literal.png\">`");
        let moved = rewrite(&mixed, "note.md", "docs/note.md", "note.md", "docs/note.md").unwrap();
        assert!(moved.contains("![Other](../images/other.png)"));
        assert!(moved.contains("`<img src=\"literal.png\">`"));
        assert_eq!(
            markdown::referenced_assets("docs/note.md", &next),
            BTreeSet::from(["images/new name.png".into()])
        );
    }
    #[test]
    fn wiki_and_markdown_references_resolve_without_including_code_or_metadata() {
        let source = "---\nexample: '[[Hidden]]'\n---\n[[Target|Alias]] [regular](Target.md) `[[Code]]`\n\n```\n[[Fence]]\n```\n";
        assert_eq!(
            targets("docs/source.md", source),
            BTreeSet::from(["docs/Target.md".into()])
        );
    }
    #[test]
    fn rename_changes_only_destinations_and_rebases_a_moved_note() {
        let source = "---\ntitle: Keep\n---\n[[Old|Label]] [link](Old.md \"title\")\n[reference][id]\n\n[id]: <Old.md> 'keep'\n`[[Old]]`\n";
        let renamed = rewrite(
            source,
            "docs/source.md",
            "docs/source.md",
            "docs/Old.md",
            "docs/New name.md",
        )
        .unwrap();
        assert!(renamed.contains("[[New name.md|Label]]"));
        assert!(renamed.contains("[link](New%20name.md \"title\")"));
        assert!(renamed.contains("[id]: <New%20name.md> 'keep'"));
        assert!(renamed.contains("`[[Old]]`"));
        assert_eq!(
            rewrite(
                "![Image](images/pic.png)",
                "note.md",
                "docs/note.md",
                "note.md",
                "docs/note.md"
            )
            .unwrap(),
            "![Image](../images/pic.png)"
        );
    }

    #[test]
    fn external_relative_links_rebase_when_document_depth_changes() {
        let source = "See [report](<../../../sibling/docs/report.md>) and [anchor](<../../../sibling/README.md#section>).";
        let deeper = rewrite(
            source,
            "a/b/doc.md",
            "a/b/legacy/doc.md",
            "a/b/doc.md",
            "a/b/legacy/doc.md",
        )
        .unwrap();
        assert_eq!(
            deeper,
            "See [report](<../../../../sibling/docs/report.md>) and [anchor](<../../../../sibling/README.md#section>)."
        );
        let back = rewrite(
            &deeper,
            "a/b/legacy/doc.md",
            "a/b/doc.md",
            "a/b/legacy/doc.md",
            "a/b/doc.md",
        )
        .unwrap();
        assert_eq!(back, source);
        let to_root = rewrite(&deeper, "a/b/legacy/doc.md", "doc.md", "a/b/legacy/doc.md", "doc.md")
            .unwrap();
        assert_eq!(
            to_root,
            "See [report](<../sibling/docs/report.md>) and [anchor](<../sibling/README.md#section>)."
        );
        let same_depth = rewrite(
            source,
            "a/b/doc.md",
            "x/y/doc.md",
            "a/b/doc.md",
            "x/y/doc.md",
        )
        .unwrap();
        assert_eq!(same_depth, source);
    }
}
