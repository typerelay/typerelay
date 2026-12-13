//! Shared rich-text normalization and rendering. Callers provide assets, time and answers.
use crate::template::{RenderRequest, Step, Template, Variable};
use ammonia::Builder;
use pulldown_cmark::{CowStr, Event, Options, Parser, Tag, TagEnd, html};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::borrow::Cow;
use std::sync::LazyLock;
use base64::{Engine as _, engine::general_purpose::STANDARD};

type PendingImage=(usize,Vec<Event<'static>>,usize,Option<std::ops::Range<usize>>);

const ASSET_PREFIX: &str = "typerelay-asset:";
static STYLE_ALIGN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^text-align:(left|center|right|justify);?$").unwrap());
static UNDERLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)\+\+(.+?)\+\+").unwrap());
static IMAGE_TITLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?s)\s+((?:\"(?:\\.|[^\"\\])*\"|'(?:\\.|[^'\\])*'|\((?:\\.|[^)\\])*\)))\s*\)?$"#).unwrap());
static ASSET_REF: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)typerelay-asset:([a-f0-9]{64})"#).unwrap());
static IMAGE_ALT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?is)<img\b[^>]*\balt=["']([^"']*)["'][^>]*>"#).unwrap());
static BLOCK_TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)</?(?:p|div|h[1-6]|li|tr|blockquote|pre|br|hr)[^>]*>").unwrap());
static ANY_TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<[^>]*>").unwrap());
static RTF_IMAGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?is)<img\b[^>]*\bsrc=["']data:image/(png|jpeg);base64,([^"']+)["'][^>]*>"#).unwrap());
static IMAGE_TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<img\b[^>]*>").unwrap());
static SANITIZER: LazyLock<Builder<'static>> = LazyLock::new(|| {
    let mut builder = Builder::default();
    builder
			.add_tags(["u", "s", "del", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col", "svg", "g", "path", "circle", "ellipse", "line", "polyline", "polygon", "rect", "text"])
			.add_generic_attributes(["class", "title", "align", "style", "data-align", "data-asset", "data-placement", "width", "height", "viewBox", "fill", "stroke", "stroke-width", "d", "x", "y", "x1", "x2", "y1", "y2", "cx", "cy", "r", "rx", "ry", "points"])
			.add_tag_attributes("img", ["src", "alt", "title", "width", "height", "data-asset", "data-source-url"])
			.add_tag_attributes("a", ["href", "title", "target"])
			.url_schemes(["http", "https", "mailto", "tel", "data", "typerelay-asset"].into_iter().collect())
			// ammonia drops non-whitelisted URL schemes before this filter, so "data" stays in url_schemes for img src; here every other data: URL is removed, keeping only data:image/ image sources.
			.attribute_filter(|element,attribute,value|if attribute=="style"{let normalized=value.trim().to_ascii_lowercase().replace(' ',"");STYLE_ALIGN.is_match(&normalized).then_some(Cow::Owned(normalized))}else{let lower=value.trim().to_ascii_lowercase();if lower.starts_with("data:")&&!(element=="img"&&attribute=="src"&&lower.starts_with("data:image/")){None}else{Some(Cow::Borrowed(value))}});
    builder
});

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RichRequest {
    pub markdown: String,
    pub variables: BTreeMap<String, Variable>,
    pub values: BTreeMap<String, String>,
    pub assets: BTreeMap<String, String>,
    pub now_ms: i64,
    pub offset_minutes: i32,
    pub preview: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RichStep { Content { markdown: String, text: String, html: String, rtf: String, #[serde(default)] characters: usize }, Enter, Tab }

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RichRendered {
    #[serde(default)] pub characters: usize,
    pub markdown: String,
    pub text: String,
    pub html: String,
    pub rtf: String,
    pub assets: Vec<String>,
    pub variables: BTreeMap<String, Variable>,
    pub fields: Vec<String>,
    pub steps: Vec<RichStep>,
    pub enter_actions: usize,
    #[serde(default, skip_serializing_if = "crate::template::no_tab_actions")]
    pub tab_actions: usize,
}

pub struct RichText;
impl RichText {
    fn options() -> Options {
        Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS | Options::ENABLE_FOOTNOTES | Options::ENABLE_GFM
    }

    fn valid_asset(value: &str) -> Option<String> {
        let id = value.strip_prefix(ASSET_PREFIX)?;
        (id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit())).then(|| id.to_ascii_lowercase())
    }

    fn safe_url(value: &str) -> bool {
        let lower = value.trim().to_ascii_lowercase();
        lower.starts_with('#') || lower.starts_with('/') || ["https:", "http:", "mailto:", "tel:", ASSET_PREFIX].iter().any(|scheme| lower.starts_with(scheme))
    }

    fn sanitizer() -> &'static Builder<'static> { &SANITIZER }
    fn code_spans(markdown:&str)->Vec<std::ops::Range<usize>>{
        let mut spans=Vec::new();let mut block=None;
        for(event,range)in Parser::new_ext(markdown,Self::options()).into_offset_iter(){match event{
            Event::Start(Tag::CodeBlock(_))=>block=Some(range.start),
            Event::End(TagEnd::CodeBlock)=>if let Some(start)=block.take(){spans.push(start..range.end);},
            Event::Code(_)=>spans.push(range),_=>(),
        }}spans
    }
    fn syntax(markdown:&str)->String{let code=Self::code_spans(markdown);UNDERLINE.replace_all(markdown,|captures:&regex::Captures<'_>|{let whole=captures.get(0).unwrap();if code.iter().any(|range|range.start<whole.end()&&range.end>whole.start()){whole.as_str().to_owned()}else{format!("<u>{}</u>",&captures[1])}}).into_owned()}

    fn replace_values(source:&str,replacements:&BTreeMap<String,String>,escape:impl Fn(&str)->String)->String{let mut output=String::new();let mut position=0;while let Some((index,marker,value))=replacements.iter().filter_map(|(marker,value)|source[position..].find(marker).map(|index|(position+index,marker,value))).min_by_key(|found|found.0){output.push_str(&source[position..index]);output.push_str(&escape(value));position=index+marker.len();}output.push_str(&source[position..]);output}
    fn answer_url(source:&str,replacements:&BTreeMap<String,String>)->Result<CowStr<'static>,String>{
        if replacements.iter().any(|(marker,value)|source.contains(marker)&&!Self::safe_url(value)){return Err("Template link values must use HTTP, HTTPS, mailto, tel, an anchor, or a TypeRelay asset".into());}
        Ok(Self::replace_values(source,replacements,|value|value.trim().chars().map(|c|if c.is_ascii_whitespace()||c.is_ascii_control()||"\\()<>\"'".contains(c){format!("%{:02X}",c as u32)}else{c.to_string()}).collect()).into())
    }
    fn answer(event:Event<'_>,replacements:&BTreeMap<String,String>)->Result<Event<'static>,String>{
        let literal=|value:&str|CowStr::from(Self::replace_values(value,replacements,str::to_owned));
        Ok(match event{
            Event::Text(value)=>Event::Text(literal(&value)),Event::Code(value)=>Event::Code(literal(&value)),
            Event::FootnoteReference(value)=>Event::FootnoteReference(literal(&value)),Event::Start(Tag::FootnoteDefinition(value))=>Event::Start(Tag::FootnoteDefinition(literal(&value))),
            Event::Html(value)=>Event::Html(Self::replace_values(&value,replacements,|value|html_escape::encode_quoted_attribute(value).into_owned()).into()),
            Event::InlineHtml(value)=>Event::InlineHtml(Self::replace_values(&value,replacements,|value|html_escape::encode_quoted_attribute(value).into_owned()).into()),
            Event::Start(Tag::Link{link_type,dest_url,title,id})=>Event::Start(Tag::Link{link_type,dest_url:Self::answer_url(&dest_url,replacements)?,title:literal(&title),id:id.into_static()}),
            Event::Start(Tag::Image{link_type,dest_url,title,id})=>Event::Start(Tag::Image{link_type,dest_url:Self::answer_url(&dest_url,replacements)?,title:literal(&title),id:id.into_static()}),
            Event::Start(Tag::CodeBlock(pulldown_cmark::CodeBlockKind::Fenced(info)))=>{let info=literal(&info);if info.contains('\n'){return Err("Code block language must be single-line".into());}Event::Start(Tag::CodeBlock(pulldown_cmark::CodeBlockKind::Fenced(info)))},
            event=>event.into_static(),
        })
    }

    pub fn images_json(input:&str)->String{let result=(||->Result<serde_json::Value,String>{let markdown:String=serde_json::from_str(input).map_err(|error|error.to_string())?;if markdown.len()>16*1048576{return Err("Image preparation exceeds 16 MiB".into());}let mut images=Vec::new();let mut image:Option<PendingImage>=None;let code=Self::code_spans(&markdown);let mut block=None;let mut parser=Parser::new_ext(&markdown,Self::options()).into_offset_iter();let events:Vec<_>=parser.by_ref().collect();let definitions=parser.reference_definitions();
        for(event,range)in events{match event{
            Event::Start(Tag::HtmlBlock)=>block=Some(range.start),Event::End(TagEnd::HtmlBlock)=>block=None,
            Event::Start(Tag::Image{ref id,..})=>if let Some((_,events,depth,_))=&mut image{events.push(event.into_static());*depth+=1;}else{let definition=definitions.get(id).map(|definition|definition.span.clone());image=Some((range.start,vec![event.into_static()],1,definition));},
            Event::End(TagEnd::Image)=>if let Some((_,events,depth,_))=&mut image{events.push(event.clone().into_static());*depth-=1;if *depth>0{continue;}let(start,events,_,definition)=image.take().unwrap();let source=&markdown[definition.unwrap_or(start..range.end)];let title=IMAGE_TITLE.captures(source).map(|capture|capture[1].to_string());let mut html=String::new();html::push_html(&mut html,events.into_iter());let mut end=start+2;let mut depth=1;while end<markdown.len(){if let Some(range)=code.iter().find(|range|range.contains(&end)){end=range.end;continue;}match markdown.as_bytes()[end]{b'\\'=>{end+=2;continue;},b'['=>depth+=1,b']'=>{depth-=1;if depth==0{break;}},_=>(),}end+=1;}images.push(serde_json::json!({"start":start,"end":range.end,"html":html,"label":&markdown[start+2..end],"title":title}));},
            Event::Html(value)|Event::InlineHtml(value)if image.is_none()=>images.push(serde_json::json!({"start":range.start,"end":range.end,"html":value.as_ref(),"block":block})),
            event=>if let Some((_,events,_,_))=&mut image{events.push(event.into_static());},
        }}Ok(serde_json::json!(images))})();result.unwrap_or_else(|error|serde_json::json!({"error":error})).to_string()}

    fn validate_actions(markdown: &str) -> Result<(), String> {
        let mut top_level_actions = BTreeSet::new();
        if markdown.contains("{{key:tab}}") || markdown.contains("{{key:enter}}") {
            let mut depth = 0;
            let mut paragraph = false;
            for (event, range) in Parser::new_ext(markdown, Self::options()).into_offset_iter() {
                match event {
                    Event::Start(tag) => {
                        if depth == 0 {
                            paragraph = matches!(tag, Tag::Paragraph);
                            if paragraph && markdown[range.clone()].trim() == "{{key:tab}}" { top_level_actions.insert(range.start); }
                        }
                        depth += 1;
                    }
                    // Legacy Enter lines can share a paragraph with adjacent text.
                    Event::Text(_) if paragraph && depth == 1 => {
                        top_level_actions.extend(markdown[range.clone()].match_indices("{{key:enter}}").map(|(offset, _)| range.start + offset));
                    }
                    Event::End(_) => depth -= 1,
                    _ => ()
                }
            }
        }
        let mut line_start = 0;
        for line in markdown.split_inclusive('\n') {
            for (marker, key) in [("{{key:enter}}", "Enter"), ("{{key:tab}}", "Tab")] {
                for (offset, _) in line.match_indices(marker) {
                    let escaped = line[..offset].bytes().rev().take_while(|&byte| byte == b'\\').count() % 2 != 0;
                    if !escaped && (line.trim() != marker || !top_level_actions.contains(&(line_start + offset))) {
                        return Err(format!("Rich-text {key} actions must be on their own line between blocks"));
                    }
                }
            }
            line_start += line.len();
        }
        Ok(())
    }

    fn rewrite_assets<'a>(parser: impl Iterator<Item=Event<'a>>, provided: &BTreeMap<String, String>, found: &mut BTreeSet<String>) -> Vec<Event<'a>> {
        parser.map(|event| match event {
            Event::Start(Tag::Image { link_type, dest_url, title, id }) => {
                if let Some(asset) = Self::valid_asset(&dest_url) {
                    found.insert(asset.clone());
                    let destination = provided.get(&asset).cloned().unwrap_or_else(|| format!("{ASSET_PREFIX}{asset}"));
                    Event::Start(Tag::Image { link_type, dest_url: CowStr::Boxed(destination.into_boxed_str()), title, id })
                } else { Event::Start(Tag::Image { link_type, dest_url, title, id }) }
            }
			Event::Html(value)=>{let replaced=ASSET_REF.replace_all(&value,|captures:&regex::Captures<'_>|{let id=captures[1].to_ascii_lowercase();found.insert(id.clone());provided.get(&id).cloned().unwrap_or_else(||format!("{ASSET_PREFIX}{id}"))});Event::Html(CowStr::Boxed(replaced.into_owned().into_boxed_str()))},
			Event::InlineHtml(value)=>{let replaced=ASSET_REF.replace_all(&value,|captures:&regex::Captures<'_>|{let id=captures[1].to_ascii_lowercase();found.insert(id.clone());provided.get(&id).cloned().unwrap_or_else(||format!("{ASSET_PREFIX}{id}"))});Event::InlineHtml(CowStr::Boxed(replaced.into_owned().into_boxed_str()))},
            other => other,
        }).collect()
    }

    fn raw_text(html: &str) -> String {
		let html=IMAGE_ALT.replace_all(html,"[Image: $1]");
		let with_breaks = BLOCK_TAG.replace_all(&html, "\n");
		let mut text=html_escape::decode_html_entities(&ANY_TAG.replace_all(&with_breaks, "")).replace("\r\n", "\n");while text.contains("\n\n"){text=text.replace("\n\n","\n");}text.trim_matches('\n').into()
    }

	fn rtf_text(output:&mut String,value:&str){for unit in value.encode_utf16(){match unit{92=>output.push_str("\\\\"),123=>output.push_str("\\{"),125=>output.push_str("\\}"),10=>output.push_str("\\line "),9=>output.push_str("\\tab "),32..=126=>output.push(char::from_u32(unit as u32).unwrap()),_=>output.push_str(&format!("\\u{}?",unit as i16)),}}}
	fn rtf_markup_text(output:&mut String,value:&str){for part in value.split_inclusive(['\u{e000}','\u{e001}']){if part.ends_with('\u{e000}'){Self::rtf_text(output,part.trim_end_matches('\u{e000}'));output.push_str("\\ul ");}else if part.ends_with('\u{e001}'){Self::rtf_text(output,part.trim_end_matches('\u{e001}'));output.push_str("\\ul0 ");}else{Self::rtf_text(output,part);}}}
	fn rtf_html(output:&mut String,value:&str){let sanitized=Self::sanitizer().clean(value).to_string().replace("<u>","\u{e000}").replace("</u>","\u{e001}");if sanitized.contains("text-align:center"){output.push_str("\\qc ");}else if sanitized.contains("text-align:right"){output.push_str("\\qr ");}else if sanitized.contains("text-align:justify"){output.push_str("\\qj ");}let mut offset=0;for capture in RTF_IMAGE.captures_iter(&sanitized){let whole=capture.get(0).unwrap();Self::rtf_markup_text(output,&Self::raw_text(&sanitized[offset..whole.start()]));if let Ok(bytes)=STANDARD.decode(&capture[2]){output.push_str("{\\pict");output.push_str(if &capture[1].to_ascii_lowercase()=="png"{"\\pngblip"}else{"\\jpegblip"});output.push(' ');for byte in bytes{output.push_str(&format!("{byte:02x}"));}output.push('}');}offset=whole.end();}Self::rtf_markup_text(output,&Self::raw_text(&sanitized[offset..]));if sanitized.contains("text-align:"){output.push_str("\\ql ");}}
	fn rtf(events:Vec<Event<'_>>)->String{let mut output=String::from("{\\rtf1\\ansi\\deff0\\uc1 ");let mut image=false;for event in events{match event{Event::Start(Tag::Strong)=>output.push_str("\\b "),Event::End(TagEnd::Strong)=>output.push_str("\\b0 "),Event::Start(Tag::Emphasis)=>output.push_str("\\i "),Event::End(TagEnd::Emphasis)=>output.push_str("\\i0 "),Event::Start(Tag::Strikethrough)=>output.push_str("\\strike "),Event::End(TagEnd::Strikethrough)=>output.push_str("\\strike0 "),Event::Start(Tag::Heading{level,..})=>output.push_str(&format!("\\b\\fs{} ",match level{pulldown_cmark::HeadingLevel::H1=>40,pulldown_cmark::HeadingLevel::H2=>34,pulldown_cmark::HeadingLevel::H3=>30,pulldown_cmark::HeadingLevel::H4=>26,pulldown_cmark::HeadingLevel::H5=>24,pulldown_cmark::HeadingLevel::H6=>22})),Event::End(TagEnd::Heading(_))=>output.push_str("\\b0\\fs24\\par "),Event::Start(Tag::BlockQuote(_))=>output.push_str("\\li360\\i "),Event::End(TagEnd::BlockQuote(_))=>output.push_str("\\li0\\i0\\par "),Event::Start(Tag::CodeBlock(_))=>output.push_str("\\fmodern "),Event::End(TagEnd::CodeBlock)=>output.push_str("\\f0\\par "),Event::Start(Tag::Item)=>output.push_str("\\bullet\\tab "),Event::End(TagEnd::Item)|Event::End(TagEnd::Paragraph)=>output.push_str("\\par "),Event::End(TagEnd::TableCell)=>output.push_str("\\tab "),Event::End(TagEnd::TableRow)=>output.push_str("\\par "),Event::Start(Tag::Image{dest_url,title,..})=>{image=true;let value=dest_url.as_ref();let encoded=value.split_once(",").filter(|_|value.starts_with("data:image/")).and_then(|(_,data)|STANDARD.decode(data).ok());if let Some(bytes)=encoded{let kind=if value.starts_with("data:image/png"){"\\pngblip"}else if value.starts_with("data:image/jpeg"){"\\jpegblip"}else{""};if !kind.is_empty(){output.push_str("{\\pict");output.push_str(kind);output.push(' ');for byte in bytes{output.push_str(&format!("{byte:02x}"));}output.push('}');}}else{output.push_str("[Image");if !title.is_empty(){output.push_str(": ");Self::rtf_text(&mut output,&title);}output.push(']');}},Event::End(TagEnd::Image)=>image=false,Event::Text(value)|Event::Code(value)if !image=>Self::rtf_text(&mut output,&value),Event::Html(value)|Event::InlineHtml(value)=>{let tag=value.trim().to_ascii_lowercase();if tag=="<u>"{output.push_str("\\ul ");}else if tag=="</u>"{output.push_str("\\ul0 ");}else{Self::rtf_html(&mut output,&value);}},Event::HardBreak|Event::SoftBreak=>output.push_str("\\line "),Event::Rule=>output.push_str("\\par ____________________\\par "),Event::TaskListMarker(done)=>output.push_str(if done{"[x] "}else{"[ ] "}),_=>(),}}output.push('}');output}

    fn render_fragment(markdown: &str, assets: &BTreeMap<String, String>, replacements:&BTreeMap<String,String>) -> Result<(String, String, String, Vec<String>, usize), String> {
        if markdown.len() > 65536 || markdown.chars().any(|character| character.is_control() && character != '\n' && character != '\t') { return Err("Rich text must contain at most 65536 UTF-8 bytes; only newline/tab controls are allowed".into()); }
		let syntax=Self::syntax(markdown);
		let parser = Parser::new_ext(&syntax, Self::options());
        let mut found = BTreeSet::new();
        let answered=parser.map(|event|Self::answer(event,replacements)).collect::<Result<Vec<_>,_>>()?;
        let events = Self::rewrite_assets(answered.into_iter(), assets, &mut found);
        for event in &events {
            match event {
                Event::Start(Tag::Link { dest_url, .. }) if !Self::safe_url(dest_url) || dest_url.trim().to_ascii_lowercase().starts_with("data:") => return Err("Links must use HTTP, HTTPS, mailto, tel, or an anchor".into()),
                Event::Start(Tag::Image { dest_url, .. }) if !(Self::safe_url(dest_url) || dest_url.trim().to_ascii_lowercase().starts_with("data:image/")) => return Err("Images must use HTTP, HTTPS, or a TypeRelay asset".into()),
                _ => (),
            }
        }
        let mut rendered = String::new();
        html::push_html(&mut rendered, events.clone().into_iter());
        let sanitized = Self::sanitizer().clean(&rendered).to_string();let rtf=Self::rtf(events.clone());
		let mut text = String::new();let mut image_alt:Option<String>=None;let mut image_characters=0usize;
        let mut list_depth = 0usize;
        for event in events {
            match event {
				Event::Text(value)|Event::Code(value)=>if let Some(alt)=&mut image_alt{alt.push_str(&value)}else{text.push_str(&value)},
                Event::Html(value) | Event::InlineHtml(value) => { let cleaned=Self::sanitizer().clean(&value).to_string();let plain=Self::raw_text(&cleaned);let without=Self::raw_text(&IMAGE_TAG.replace_all(&cleaned,""));image_characters+=plain.chars().count().saturating_sub(without.chars().count());text.push_str(&plain); },
                Event::Start(Tag::List(_)) => { list_depth += 1; if !text.ends_with('\n') { text.push('\n'); } },
                Event::End(TagEnd::List(_)) => { list_depth = list_depth.saturating_sub(1); if !text.ends_with('\n') { text.push('\n'); } },
                Event::Start(Tag::Item) => { text.push_str(&"  ".repeat(list_depth.saturating_sub(1))); text.push_str("• "); },
                Event::End(TagEnd::Item) | Event::End(TagEnd::Paragraph) | Event::End(TagEnd::Heading(_)) | Event::End(TagEnd::TableRow) | Event::End(TagEnd::CodeBlock) | Event::End(TagEnd::BlockQuote(_)) => if !text.ends_with('\n') { text.push('\n'); },
                Event::End(TagEnd::TableCell) => text.push('\t'),
                Event::HardBreak | Event::SoftBreak | Event::Rule => text.push('\n'),
                Event::TaskListMarker(done) => text.push_str(if done { "[x] " } else { "[ ] " }),
				Event::Start(Tag::Image{..})=>image_alt=Some(String::new()),Event::End(TagEnd::Image)=>{let alt=image_alt.take().unwrap_or_default();image_characters+=7+if alt.is_empty(){0}else{2+alt.chars().count()};text.push_str("[Image");if !alt.is_empty(){text.push_str(": ");text.push_str(&alt);}text.push(']');},
                _ => (),
            }
        }
        while text.contains("\n\n\n") { text = text.replace("\n\n\n", "\n\n"); }
		let characters=text.trim_end().chars().count().saturating_sub(image_characters);
		Ok((text.trim_end().into(), sanitized, rtf, found.into_iter().collect(), characters))
    }

    pub fn render(mut request: RichRequest) -> Result<RichRendered, String> {
        request.markdown = request.markdown.replace("\r\n", "\n");
        Self::validate_actions(&request.markdown)?;
		let validated=Template::render(RenderRequest{template:Template{text:request.markdown.clone(),variables:request.variables},values:request.values.clone(),now_ms:request.now_ms,offset_minutes:request.offset_minutes,preview:request.preview})?;if validated.cursor.is_some(){return Err("Cursor position is supported only in Text snippets".into());}let decoded=html_escape::decode_html_entities(&request.markdown);let mut prefix="TYRELAYVARIABLE".to_string();while request.markdown.contains(&prefix)||decoded.contains(&prefix){prefix.push('X');}let mut marker_values=BTreeMap::new();let mut replacements=BTreeMap::new();for(name,field)in &validated.template.variables{if Template::builtin(name){continue;}let value=request.values.get(name).unwrap_or(&field.default);let value=if request.preview&&value.is_empty(){format!("[{}]",field.label)}else{value.clone()};let marker=format!("{prefix}{}TOKEN",replacements.len());marker_values.insert(name.clone(),marker.clone());replacements.insert(marker,value);}let rendered=Template::render(RenderRequest{template:validated.template.clone(),values:marker_values,now_ms:request.now_ms,offset_minutes:request.offset_minutes,preview:false})?;
        let mut steps = Vec::new();
        let mut all_assets = BTreeSet::new();
        let mut full_html = String::new();
		let mut full_rtf=String::new();
        let mut full_text = String::new();
        let mut characters=0;
        for step in &rendered.steps {
            match step {
                Step::Enter => steps.push(RichStep::Enter),
                Step::Tab => steps.push(RichStep::Tab),
                Step::Text { text } if (rendered.enter_actions > 0 || rendered.tab_actions > 0) && text.trim().is_empty() => (),
				Step::Text { text: source } => {
                    // Resolved HTML is valid Markdown; retain the original Markdown only on the saved document.
					let (text, html, rtf, assets, count) = Self::render_fragment(source, &request.assets, &replacements)?;let markdown=html.clone();
                    characters+=count;
                    all_assets.extend(assets);
                    full_text.push_str(&text);
                    full_html.push_str(&html);
					full_rtf.push_str(rtf.strip_prefix("{\\rtf1\\ansi\\deff0\\uc1 ").and_then(|body|body.strip_suffix('}')).unwrap_or(&rtf));
					steps.push(RichStep::Content { markdown, text, html, rtf, characters:count });
                }
            }
        }
		let rtf=format!("{{\\rtf1\\ansi\\deff0\\uc1 {full_rtf}}}");
        Ok(RichRendered { characters, markdown: request.markdown, text: full_text, html: full_html, rtf, assets: all_assets.into_iter().collect(), variables: rendered.template.variables, fields: rendered.fields, steps, enter_actions: rendered.enter_actions, tab_actions: rendered.tab_actions })
    }

    pub fn json(input: &str) -> String {
        let result = serde_json::from_str::<RichRequest>(input).map_err(|error| error.to_string()).and_then(Self::render);
        match result { Ok(rendered) => serde_json::to_string(&rendered).unwrap(), Err(error) => serde_json::json!({"error":error}).to_string() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn render(markdown: &str) -> RichRendered { RichText::render(RichRequest { markdown: markdown.into(), ..Default::default() }).unwrap() }
    #[test] fn cursor_is_text_only(){assert!(RichText::render(RichRequest { markdown:"Hello {{cursor:here}}".into(),variables:BTreeMap::new(),values:BTreeMap::new(),now_ms:0,offset_minutes:0,preview:false,assets:BTreeMap::new() }).is_err());}
    #[test]
    fn combined_rtf_keeps_trailing_braces_balanced() {
        let balanced=|rtf:&str|{let(mut depth,mut escaped)=(0i32,false);for character in rtf.chars(){if escaped{escaped=false;}else if character=='\\'{escaped=true;}else if character=='{'{depth+=1;}else if character=='}'{depth-=1;assert!(depth>=0,"{rtf}");}}depth==0};
        let value=render("<div>Literal {x}</div>");assert!(value.rtf.ends_with("\\{x\\}}"),"{}",value.rtf);assert!(balanced(&value.rtf));
        let value=render("# Heading\n\n<img src=\"data:image/png;base64,AA==\">");assert!(value.rtf.ends_with("{\\pict\\pngblip 00}}"),"{}",value.rtf);assert!(balanced(&value.rtf));
    }
    #[test]
    fn renders_gfm_and_plain_projection() {
		let value = render("# Heading\n\n- **One**\n- ~~Two~~\n\n| A | B |\n|---|---|\n| C | D |\n\n++Under++\n\n<p style=\"text-align:center\">Centered</p>");
        assert!(value.html.contains("<h1>Heading</h1>"));
        assert!(value.html.contains("<table>"));
        assert!(value.text.contains("Heading"));
        assert!(value.text.contains("• One"));
		assert!(value.html.contains("<u>Under</u>"));assert!(value.html.contains("text-align:center"));assert!(value.rtf.contains("\\ul Under\\ul0"));assert!(value.rtf.contains("\\qc"));
    }
    #[test]
    fn sanitizes_raw_html_and_urls() {
        let value = render("<u onclick=\"bad()\">safe</u><script>bad()</script>");
        assert!(value.html.contains("<u>safe</u>"));
        assert!(!value.html.contains("onclick"));
        assert!(!value.html.contains("<script"));
        assert!(RichText::render(RichRequest { markdown: "[bad](javascript:alert(1))".into(), ..Default::default() }).is_err());
    }
    #[test]
    fn raw_html_data_links_are_stripped_but_data_image_sources_survive() {
        let value = render("<a href=\"data:text/html;base64,PHNjcmlwdD5iYWQoKTwvc2NyaXB0Pg==\">Bad</a><img src=\"data:image/png;base64,AA==\" alt=\"dot\">");
        assert!(!value.html.contains("data:text/html"));
        assert!(!value.html.contains("href=\"data:"));
        assert!(value.html.contains("src=\"data:image/png;base64,AA==\""));
        for (tag,attribute) in [("a","href"),("img","srcset"),("video","poster"),("body","background"),("blockquote","cite"),("form","action"),("button","formaction")] {
            let value = render(&format!("<{tag} {attribute}=\"data:image/png;base64,AA==\">x</{tag}>"));
            assert!(!value.html.contains(&format!("{attribute}=\"data:")), "{attribute} kept a data: URL in {0}", value.html);
        }
        assert!(!render("<img src=\"data:text/html,x\">x").html.contains("src=\"data:"));
        assert!(RichText::render(RichRequest { markdown: "[bad](data:text/html,x)".into(), ..Default::default() }).is_err());
        assert!(RichText::render(RichRequest { markdown: "[bad](data:image/png;base64,AA==)".into(), ..Default::default() }).is_err());
    }
    #[test]
    fn extracts_and_resolves_assets() {
        let id = "a".repeat(64);
        let mut request = RichRequest { markdown: format!("![Logo]({ASSET_PREFIX}{id})"), ..Default::default() };
        request.assets.insert(id.clone(), "data:image/png;base64,AA==".into());
        let value = RichText::render(request).unwrap();
        assert_eq!(value.assets, [id]);
        assert!(value.html.contains("data:image/png;base64,AA=="));
		assert!(value.rtf.contains("\\pngblip 00"));
    }
    #[test]
    fn escapes_answers_and_requires_block_actions() {
        let mut request = RichRequest { markdown: "Hello {{name}}\n\n{{key:enter}}\n\nDone".into(), ..Default::default() };
        request.values.insert("name".into(), "<script>bad()</script> **bold**".into());
        let value = RichText::render(request).unwrap();
        assert!(!value.html.contains("<script>"));
        assert!(!value.html.contains("<strong>bold</strong>"));
        assert_eq!(value.enter_actions, 1);
        assert!(RichText::render(RichRequest { markdown: "Before {{key:enter}} after".into(), ..Default::default() }).is_err());
    }
    #[test]
    fn enter_requires_a_top_level_paragraph_and_skips_action_separators() {
        for markdown in ["```text\n{{key:enter}}\n```", "<pre>\n{{key:enter}}\n</pre>", "- List\n  {{key:enter}}", "    {{key:enter}}", "*Before\n{{key:enter}}\nAfter*"] {
            assert!(RichText::render(RichRequest { markdown: markdown.into(), ..Default::default() }).is_err(), "{markdown}");
        }
        assert_eq!(render(r"Literal \{{key:enter}}").enter_actions, 0);
        let legacy = render("Before\n{{key:enter}}\nAfter");
        assert!(matches!(&legacy.steps[..], [RichStep::Content { text: before, .. }, RichStep::Enter, RichStep::Content { text: after, .. }] if before == "Before" && after == "After"));
        let value = render("\n{{key:enter}}\n\n{{key:enter}}\n");
        assert!(matches!(&value.steps[..], [RichStep::Enter, RichStep::Enter]));
    }
    #[test]
    fn tab_actions_separate_rich_fragments() {
        let value = render("**Jane**\n\n{{key:tab}}\n\n*Doe*\n\n{{key:tab}}\n\n{{key:tab}}");
        assert_eq!(value.tab_actions, 3);
        assert_eq!(value.enter_actions, 0);
        assert!(matches!(&value.steps[..], [RichStep::Content { .. }, RichStep::Tab, RichStep::Content { .. }, RichStep::Tab, RichStep::Tab]));
        assert!(value.html.contains("<strong>Jane</strong>"));
        assert!(value.html.contains("<em>Doe</em>"));
        assert!(!value.text.contains("key:tab"));
        assert_eq!(render(r"Before \{{key:tab}} after").tab_actions, 0);
        for markdown in ["Before {{key:tab}} after", r"Before \\{{key:tab}} after", "```text\n{{key:tab}}\n```", "<pre>\n{{key:tab}}\n</pre>", "Before\n{{key:tab}}\nAfter"] {
            assert!(RichText::render(RichRequest { markdown: markdown.into(), ..Default::default() }).is_err());
        }
    }

	#[test]
	fn template_values_are_escaped_by_context(){let mut request=RichRequest{markdown:"[Profile]({{url}})\n\nHello {{name}}\n\n<span title=\"{{name}}\">raw</span>".into(),preview:false,..Default::default()};request.values.insert("url".into(),"https://example.com/a?q=1".into());request.values.insert("name".into(),"<b>*literal*</b>".into());let value=RichText::render(request).unwrap();assert!(value.html.contains("href=\"https://example.com/a?q=1\""));assert!(!value.html.contains("<strong>literal</strong>"));assert!(!value.html.contains("<b>"));let mut bad=RichRequest{markdown:"[Bad]({{url}})".into(),preview:false,..Default::default()};bad.values.insert("url".into(),"javascript:alert(1)".into());assert!(RichText::render(bad).is_err());}
	#[test]
	fn link_answers_cannot_create_markdown_nodes(){
		for markdown in ["[Visit]({{url}})","[Visit](<{{url}}>)"] {for url in ["https://example.test) ![tracker](https://tracker.example/pixel","https://example.test/++abc++?q=a+b","https://example.test/a(b)","https://example.test/\\) **extra**","https://example.test/\" title\" <b>extra</b>","https://[2001:db8::1]/café?q=1&x=2","https://example.test/a\n![tracker](https://tracker.example/pixel"] {
			let mut request=RichRequest{markdown:markdown.into(),preview:false,..Default::default()};request.variables.insert("url".into(),Variable{multiline:true,..Default::default()});request.values.insert("url".into(),url.into());
			let rendered=RichText::render(request).unwrap();assert_eq!(rendered.html.matches("<a ").count(),1,"{url}: {}",rendered.html);assert_eq!(rendered.text,"Visit");assert!(!rendered.html.contains("<img"));assert!(!rendered.html.contains("<b>"));assert!(rendered.assets.is_empty());if url.contains("++"){assert!(rendered.html.contains(&format!("href=\"{url}\"")),"{}",rendered.html);}
		}}
	}
    #[test]
    fn literal_answers_preserve_entities_in_text_and_urls(){
        let mut request=RichRequest{markdown:"Hello {{name}} [Go]({{url}}) TYRELAYVARIABLE0TOKEN".into(),preview:false,..Default::default()};request.values.insert("name".into(),"&copy; &#43; &#x3c;b&#x3e;".into());request.values.insert("url".into(),"https://example.test/?v=&copy;&q=++abc++".into());
        let result=RichText::render(request).unwrap();assert_eq!(result.text,"Hello &copy; &#43; &#x3c;b&#x3e; Go TYRELAYVARIABLE0TOKEN");assert!(result.html.contains("href=\"https://example.test/?v=&amp;copy;&amp;q=++abc++\""));assert!(!result.html.contains("<b>"));
    }
    #[test]
    fn code_answers_remain_literal_and_cannot_close_the_code(){
        for markdown in ["`{{name}}`","```text\n{{name}}\n```","~~~text\n{{name}}\n~~~","    {{name}}\n","- item\n\n    ```text\n    {{name}}\n    ```","> ```text\n> {{name}}\n> ```","- ```text\n  {{name}}\n  ```"]{
            let value="file_name &copy; ++abc++ ``` ~~~ <b>literal</b>";let mut request=RichRequest{markdown:markdown.into(),preview:false,..Default::default()};request.values.insert("name".into(),value.into());let result=RichText::render(request).unwrap();assert!(result.text.ends_with(value),"{markdown}: {}",result.text);assert!(result.html.contains("file_name &amp;copy; ++abc++ ``` ~~~ &lt;b&gt;literal&lt;/b&gt;"),"{markdown}: {}",result.html);assert!(!result.html.contains("<u>"));assert!(result.rtf.contains("file_name &copy; ++abc++ ``` ~~~ <b>literal</b>"));
        }
    }
    #[test]
    fn entity_decoded_literals_cannot_collide_with_answer_markers(){
        for markdown in ["[Go](https://example.test/TYRELAYVARIABL&#69;0TOKEN) {{name}}","[Go](https://example.test/ \"TYRELAYVARIABL&#69;0TOKEN\") {{name}}"]{let mut request=RichRequest{markdown:markdown.into(),preview:false,..Default::default()};request.values.insert("name".into(),"Alice".into());let result=RichText::render(request).unwrap();assert_eq!(result.text,"Go Alice");assert!(result.html.contains("TYRELAYVARIABLE0TOKEN"));assert!(!result.html.contains("title=\"Alice\""));}
    }

    #[test]
    fn footnote_fields_do_not_expose_internal_markers(){
        let mut request=RichRequest{markdown:"Ref [^{{name}}]\n\n[^{{name}}]: Details".into(),preview:false,..Default::default()};request.values.insert("name".into(),"note".into());let result=RichText::render(request).unwrap();assert!(result.html.contains("href=\"#note\""));assert!(!result.html.contains("TYRELAYVARIABLE"));
    }

    #[test]
    fn answers_cannot_change_code_fences_or_image_label_emphasis(){
        let mut request=RichRequest{markdown:"```{{lang}}\ntext\n```\n\ntail".into(),preview:false,..Default::default()};request.values.insert("lang".into(),"~rust".into());let result=RichText::render(request).unwrap();assert!(result.html.ends_with("<p>tail</p>\n"));assert_eq!(result.text,"text\ntail");
        for value in ["","  edge  "]{let mut request=RichRequest{markdown:"![**`{{x}}`**](https://example.test/a)".into(),preview:false,..Default::default()};request.variables.insert("x".into(),Variable{required:false,..Default::default()});request.values.insert("x".into(),value.into());let result=RichText::render(request).unwrap();assert!(result.html.contains(&format!("alt=\"{value}\"")),"{}",result.html);assert!(!result.text.contains('*'));}
    }

    #[test]
    fn code_answers_inside_image_labels_do_not_add_literal_html_tags(){
        let mut request=RichRequest{markdown:"![`{{x}}`](https://example.test/a)".into(),preview:false,..Default::default()};request.values.insert("x".into(),"file_name &copy; <b>x</b>".into());let result=RichText::render(request).unwrap();assert!(result.html.contains("alt=\"file_name &amp;copy; &lt;b&gt;x&lt;/b&gt;\""),"{}",result.html);assert!(!result.html.contains("code"));assert_eq!(result.text,"[Image: file_name &copy; <b>x</b>]");
    }

    #[test]
    fn code_language_answers_are_substituted_without_creating_new_blocks(){
        let mut request=RichRequest{markdown:"```{{lang}}\ntext\n```".into(),preview:false,..Default::default()};request.variables.insert("lang".into(),Variable{multiline:true,..Default::default()});request.values.insert("lang".into(),"rust".into());assert!(RichText::render(request.clone()).unwrap().html.contains("language-rust"));request.values.insert("lang".into(),"rust\n</code>".into());assert!(RichText::render(request).unwrap_err().contains("single-line"));
    }

    #[test]
    fn code_replacement_keeps_following_blocks_in_the_same_quote(){
        for markdown in ["> ```\n> {{x}}\n> ```\n> tail","> ```\n> {{x}}\n> ```\n> tail\n"]{let mut request=RichRequest{markdown:markdown.into(),preview:false,..Default::default()};request.values.insert("x".into(),"x".into());let result=RichText::render(request).unwrap();assert_eq!(result.html.matches("<blockquote>").count(),1);assert!(result.html.contains("<p>tail</p>\n</blockquote>"),"{}",result.html);}
    }

    #[test]
    fn inline_code_answers_preserve_empty_whitespace_and_multiline_values(){
        for value in [""," ","  "," trailing ","a\nb","`", "[x](https://example.test) <b>x</b>"]{let mut request=RichRequest{markdown:"`{{name}}` end".into(),preview:false,..Default::default()};request.variables.insert("name".into(),Variable{required:false,multiline:true,..Default::default()});request.values.insert("name".into(),value.into());let result=RichText::render(request).unwrap();assert_eq!(result.text,format!("{value} end"));assert!(!result.html.contains("<b>"));assert!(!result.html.contains("<a "));}
    }

    #[test]
    fn parsed_images_return_exact_source_ranges_and_skip_code(){
        let markdown="😀 ![a](<https://example.test/a>)\n\n`![b](https://example.test/b)`\n\n![c][ref]\n\n[ref]: https://example.test/c\n\n<img src=https://example.test/d>";
        let parts:serde_json::Value=serde_json::from_str(&RichText::images_json(&serde_json::to_string(markdown).unwrap())).unwrap();let parts=parts.as_array().unwrap();assert_eq!(parts.len(),3);for part in parts{let source=&markdown[part["start"].as_u64().unwrap()as usize..part["end"].as_u64().unwrap()as usize];assert!(source.starts_with("![")||source.starts_with("<img"));assert!(part["html"].as_str().unwrap().contains("<img"));}
    }

	#[test]
	fn values_containing_markers_are_not_rescanned(){let mut request=RichRequest{markdown:"{{a}} {{b}}".into(),..Default::default()};request.values.insert("a".into(),"TYRELAYVARIABLE0TOKEN".into());request.values.insert("b".into(),"TYRELAYVARIABLE0TOKEN".into());let value=RichText::render(request).unwrap();assert_eq!(value.text,"TYRELAYVARIABLE0TOKEN TYRELAYVARIABLE0TOKEN");let mut other=RichRequest{markdown:"{{a}} {{b}}".into(),..Default::default()};other.values.insert("a".into(),"TYRELAYVARIABLE1TOKEN".into());other.values.insert("b".into(),"two".into());assert_eq!(RichText::render(other).unwrap().text,"TYRELAYVARIABLE1TOKEN two");}
    #[test]
    fn statistics_excludes_images_without_changing_plain_fallback() {
        let image=render("![A picture](https://example.test/image.png)");assert_eq!(image.characters,0);assert_eq!(image.text,"[Image: A picture]");
        let raw=render("<img src=\"https://example.test/image.png\" alt=\"A picture\">");assert_eq!(raw.characters,0);
        let plain=render("Hello 🌍");assert_eq!(plain.characters,7);
        let actions=render("Before\n\n{{key:enter}}\n\nAfter");assert_eq!(actions.characters,actions.text.chars().count());
    }

}
