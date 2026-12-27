use anyhow::{Context, Result, ensure};
use std::{collections::VecDeque, sync::mpsc::{self, Receiver, SyncSender}, thread, time::{Duration, Instant, SystemTime}};
use typerelay_client::desktop::Hyprland;
use zbus::{blocking::{Connection, Proxy}, proxy::CacheProperties, zvariant::OwnedObjectPath};

const WAIT: Duration = Duration::from_millis(65);
const MAX_SHORTCUT: i32 = 64;

pub(super) struct Probes(Option<SyncSender<Box<dyn FnOnce() + Send>>>);

impl Probes {
    pub(super) fn start() -> Self {
        let (sender, requests) = mpsc::sync_channel::<Box<dyn FnOnce() + Send>>(1);
        let worker = thread::Builder::new().name("shortcut-accessibility".into()).spawn(move || {
            while let Ok(request) = requests.recv() { request(); }
        });
        Self(worker.ok().map(|_| sender))
    }

    fn read<T: Send + 'static>(&self, read: impl FnOnce() -> Result<T> + Send + 'static) -> Option<Receiver<T>> {
        let (reply, result) = mpsc::sync_channel(1);
        self.0.as_ref()?.try_send(Box::new(move || {
            if let Ok(value) = read() { let _ = reply.send(value); }
        })).ok()?;
        Some(result)
    }
}

#[derive(Clone)]
struct Field {
    bus: Connection,
    owner: String,
    path: OwnedObjectPath,
}

impl Field {
    fn text(&self) -> Result<Proxy<'_>> {
        self.check_focus()?;
        let field: Proxy = zbus::blocking::proxy::Builder::new(&self.bus).destination(self.owner.as_str())?.path(self.path.as_str())?.interface("org.a11y.atspi.Text")?.cache_properties(CacheProperties::No).build()?;
        ensure!(field.call::<_, _, i32>("GetNSelections", &())? == 0, "Text is selected");
        Ok(field)
    }

    fn check_focus(&self) -> Result<()> {
        let accessible = Proxy::new(&self.bus, self.owner.as_str(), self.path.as_str(), "org.a11y.atspi.Accessible")?;
        let state: Vec<u32> = accessible.call("GetState", &())?;
        let required = (1 << 7) | (1 << 12) | (1 << 24); // Editable, focused, sensitive.
        ensure!(state.first().is_some_and(|bits| bits & required == required), "Field unavailable");
        let role: u32 = accessible.call("GetRole", &())?;
        // AT-SPI Text, Paragraph, EditBar, Entry, and Section. Password Text is excluded.
        ensure!(matches!(role, 61 | 73 | 77 | 79 | 85), "Field is not a supported text role");
        Ok(())
    }
}

#[derive(Clone)]
struct Anchor {
    field: Field,
    target: String,
    start: i32,
}

impl Anchor {
    fn offset(&self, expected: &str) -> Result<usize> {
        let field = self.field.text()?;
        let end = self.start.checked_add(i32::try_from(expected.len())?).context("Invalid shortcut range")?;
        let caret: i32 = field.get_property("CaretOffset")?;
        ensure!(caret > self.start && caret <= end, "Caret is outside shortcut");
        let observed: String = field.call("GetText", &(self.start, end))?;
        ensure!(observed == expected, "Shortcut text changed");
        ensure!(field.get_property::<i32>("CaretOffset")? == caret && field.call::<_, _, i32>("GetNSelections", &())? == 0, "Caret or selection changed");
        self.field.check_focus()?;
        Ok((caret - self.start) as usize)
    }
}

#[derive(Clone)]
pub(super) struct Proof {
    anchor: Anchor,
    expected: String,
    // uinput completion only acknowledges the kernel, not the editor.
    pending_caret: Option<i32>,
}

impl Proof {
    pub(super) fn focused(&self, probes: &Probes, target: Option<&str>) -> bool {
        if target != Some(self.anchor.target.as_str()) { return false; }
        let field = self.anchor.field.clone();
        probes.read(move || field.check_focus()).is_some_and(|result| result.recv_timeout(WAIT).is_ok())
    }

    pub(super) fn valid(&self, probes: &Probes) -> bool {
        self.offset(probes) == Some(self.expected.len())
    }

    pub(super) fn ready(&mut self, probes: &Probes, backspace: bool) -> bool {
        let proof = self.clone();
        let deadline = Instant::now() + WAIT;
        let Some(result) = probes.read(move || {
            if proof.pending_caret.is_none() && !proof.expected.is_empty() {
                ensure!(proof.anchor.offset(&proof.expected)? == proof.len(), "Shortcut changed");
                return Ok(());
            }
            let text = proof.anchor.field.text()?;
            if let Some(expected) = proof.pending_caret {
                loop {
                    let caret: i32 = text.get_property("CaretOffset")?;
                    if caret == expected { break; }
                    ensure!(caret == expected + 1 && Instant::now() < deadline, "Deletion not confirmed");
                    thread::sleep(Duration::from_millis(1));
                }
                proof.anchor.field.check_focus()?;
            }
            Ok(())
        }) else { return false; };
        if result.recv_timeout(WAIT).is_err() { return false; }
        self.pending_caret = if backspace {
            if self.expected.pop().is_none() { return false; }
            Some(self.anchor.start + self.expected.len() as i32)
        } else { None };
        true
    }

    pub(super) fn len(&self) -> usize { self.expected.len() }

    pub(super) fn offset(&self, probes: &Probes) -> Option<usize> {
        let proof = self.clone();
        probes.read(move || proof.anchor.offset(&proof.expected))?.recv_timeout(WAIT).ok()
    }
}

pub(super) fn next_stroke<T>(queue: &mut VecDeque<T>, current: impl FnOnce(&T) -> Result<bool>) -> Result<Option<T>> {
    if let Some(stroke) = queue.front() && !current(stroke)? { queue.clear(); }
    Ok(queue.pop_front())
}

pub(super) fn next_buffered<T>(queue: &mut VecDeque<T>, release: impl Fn(&T) -> bool, current: impl FnOnce() -> Result<bool>) -> Result<Option<T>> {
    // Releases must still clear held modifiers and the suppressed trigger.
    if queue.front().is_some_and(|key| !release(key)) && !current()? { queue.retain(release); }
    Ok(queue.pop_front())
}

struct Sample {
    anchor: Anchor,
    seen: String,
    sampled: SystemTime,
}

fn prefix_sample(target: &str, prefix: char) -> Result<Sample> {
    // The virtual key press must reach the app before we inspect its caret.
    thread::sleep(Duration::from_millis(8));
    let (bus, owner, fields) = Hyprland::focused_text_fields(target)?;
    ensure!(fields.len() == 1 && owner.starts_with(':'), "Ambiguous focused field");
    let field = Field { bus, owner, path: fields.into_iter().next().unwrap() };
    let text = field.text()?;
    let caret: i32 = text.get_property("CaretOffset")?;
    ensure!(caret > 0, "Caret unavailable");
    let start = (caret - MAX_SHORTCUT).max(0);
    let before: String = text.call("GetText", &(start, caret))?;
    let (start, seen) = locate_prefix(&before, start, caret, prefix).context("Typed prefix not visible")?;
    ensure!(text.get_property::<i32>("CaretOffset")? == caret && text.call::<_, _, i32>("GetNSelections", &())? == 0, "Caret or selection changed");
    field.check_focus()?;
    let sampled = SystemTime::now();
    drop(text);
    Ok(Sample { anchor: Anchor { field, target: target.to_owned(), start }, seen, sampled })
}

fn locate_prefix(before: &str, start: i32, caret: i32, prefix: char) -> Option<(i32, String)> {
    if before.chars().count() != (caret - start) as usize { return None; }
    let prefix_at = before.rfind(prefix)?;
    let seen = &before[prefix_at..];
    if !seen.is_ascii() { return None; }
    Some((caret - seen.len() as i32, seen.into()))
}

#[derive(Default)]
pub(super) struct Recovery {
    sample: Option<Receiver<Sample>>,
    anchor: Option<Anchor>,
    realign: bool,
}

impl Recovery {
    pub(super) fn start(&mut self, probes: &Probes, target: String, prefix: char) {
        *self = Self { sample: probes.read(move || prefix_sample(&target, prefix)), ..Self::default() };
    }

    pub(super) fn click(&mut self, pressed: SystemTime, pending: Option<(&str, usize)>) -> bool {
        // A second click can hide a trip outside the shortcut before the next keystroke.
        if self.realign { return false; }
        let Some((expected, _)) = pending else { return false; };
        if let Some(sample) = self.sample.take().and_then(|result| result.try_recv().ok())
            && sample.sampled < pressed && expected.starts_with(&sample.seen) {
            self.anchor = Some(sample.anchor);
        }
        self.realign = self.anchor.is_some();
        self.realign
    }

    pub(super) fn proof(&self, text: &str) -> Option<Proof> {
        Some(Proof { anchor: self.anchor.clone()?, expected: text.to_owned(), pending_caret: None })
    }

    pub(super) fn active(&self) -> bool { self.anchor.is_some() }
    pub(super) fn needs_alignment(&self) -> bool { self.realign }
    pub(super) fn realign(&mut self) { self.realign = true; }
    pub(super) fn aligned(&mut self) { self.realign = false; }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn focus_change_after_first_backspace_discards_the_remainder() {
        for suffix in ["replacement\n", "\u{16}\n", "\t", "\n"] {
            let mut queue: VecDeque<_> = "\u{8}\u{8}\u{8}\u{8}".chars().chain(suffix.chars()).collect();
            let mut fields = [";brb".to_owned(), "KEEP".to_owned()];
            let mut focused = 0;
            while let Some(key) = next_stroke(&mut queue, |_| Ok(focused == 0)).unwrap() {
                if key == '\u{8}' { fields[focused].pop(); } else { fields[focused].push(key); }
                focused = 1;
            }
            assert_eq!(fields, [";br", "KEEP"]);
            assert!(queue.is_empty());
        }
    }

    #[test]
    fn buffered_typing_stays_in_the_shortcut_field_and_keeps_releases() -> Result<()> {
        for change_after in 0..=3 {
            let mut queue = VecDeque::from([(' ', 0), ('x', 1), ('x', 2), ('x', 0), ('\n', 1), ('\n', 0)]);
            let mut typed = String::new();
            let mut released = String::new();
            while let Some((key, value)) = next_buffered(&mut queue, |key| key.1 == 0, || Ok(typed.len() < change_after))? {
                if value == 0 { released.push(key); } else { typed.push(key); }
            }
            assert_eq!(typed, &"xx\n"[..change_after]);
            assert_eq!(released, " x\n");
        }
        Ok(())
    }

    #[test]
    fn prefix_start_uses_accessible_character_offsets() {
        assert_eq!(locate_prefix("🍎;previous ;apr", 19, 34, ';'), Some((30, ";apr".into())));
        assert_eq!(locate_prefix("🍎;apr", 4, 10, ';'), None);
        assert_eq!(locate_prefix("🍎;é", 4, 7, ';'), None);
        assert_eq!(locate_prefix("previous", 4, 12, ';'), None);
    }
}
