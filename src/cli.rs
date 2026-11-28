//! The client half of the binary: the subcommands that drive an already
//! running recto over its workspace socket, rather than opening a TUI.
//!
//! Nothing here touches `App`. A client command is parsed, turned into a
//! `link::Request`, written to the socket, and answered with a process exit
//! code — which is why this half can sit beside the viewer instead of inside
//! it.

use std::io;
use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use clap::{Subcommand, ValueEnum};

use crate::highlight::ext_for_path;
use crate::{github, link, parse_pathspec, state};

#[derive(Clone, Copy, Debug, ValueEnum)]
pub(crate) enum VerdictArg {
    Approve,
    RequestChanges,
    Comment,
    Unset,
}

/// Subcommands that talk to an already-running recto over its workspace socket.
#[derive(Subcommand, Debug)]
pub(crate) enum ClientCommand {
    /// Serve a read-only web page of one or more workspaces as HTTP over a
    /// unix socket (default `$XDG_RUNTIME_DIR/recto/serve.sock`). Each request
    /// names its workspaces with repeated `?root=PATH`; the page shows each
    /// one's tour and diff and refreshes live. Nothing listens on TCP: front
    /// it with something that authenticates, such as `rig serve`.
    Serve {
        #[arg(long, value_name = "PATH")]
        socket: Option<std::path::PathBuf>,
    },
    /// Inspect or remove Recto's durable state without opening the TUI.
    State {
        #[command(subcommand)]
        command: StateCommand,
    },
    /// Retarget the diff to a jj revset or git ref, for the running viewer,
    /// the web window and the next viewer alike: the base is saved with the
    /// workspace. With a viewer running, waits for the new range to load.
    Base {
        #[arg(required_unless_present = "reset")]
        revision: Option<String>,
        /// Forget the saved base and return to the one recto picks itself.
        #[arg(long, conflicts_with = "revision")]
        reset: bool,
    },
    /// Focus a file or span in the running recto. PATHSPEC is `path`,
    /// `path:LINE`, or `path:START-END` (new-side line numbers).
    Focus { pathspec: String },
    /// Annotate spans in the running recto with numbered labels. Each SPEC is
    /// `path:LINE=label` or `path:START-END=label`; argument order sets the
    /// step numbers, and the new set replaces any previous one.
    Annotate {
        #[arg(required = true)]
        specs: Vec<String>,
    },
    /// Lay down a literate tour: a Markdown document whose headings become
    /// navigable sections and whose fenced `recto PATH:SPAN` blocks quote the
    /// diff inline. Reads BODY, or stdin when BODY is omitted. An empty body
    /// removes the tour. Coexists with `annotate`.
    ///
    /// With `--group DIR`, the tour belongs to a group of repositories instead
    /// of one: DIR is a directory that holds them (a rig's basedir), and each
    /// quote's PATH starts with the repository's directory under DIR, as in
    /// `recto api/server.go:10-20`. A group tour is shown by `recto serve`
    /// above the group's repositories; no viewer needs to be running.
    Tour {
        body: Option<String>,
        #[arg(long, value_name = "DIR")]
        group: Option<std::path::PathBuf>,
    },
    /// Write the briefing: one page that organizes the person's attention,
    /// rewritten as things change rather than appended to. Markdown, read
    /// from BODY or stdin; an empty body removes it. Quotes work as in a
    /// group tour, and a fenced `ask ID` block is a question the person
    /// answers in place, its `- ` lines offered as choices.
    ///
    /// The briefing belongs to a group of repositories: DIR, or
    /// `$RIG_BASEDIR` when that's set. `recto serve` pins it above the
    /// tours; no viewer needs to be running.
    Brief {
        body: Option<String>,
        #[arg(long, value_name = "DIR")]
        group: Option<std::path::PathBuf>,
    },
    /// Write a named document for a group of repositories: a plan, a PR
    /// body, notes worth keeping in view. `recto serve` shows each as a tab
    /// beside the repos' diffs, the group tour among them as the doc named
    /// `tour`. Markdown from BODY or stdin, quotes as in a group tour; an
    /// empty body removes it. DIR defaults to `$RIG_BASEDIR`.
    Doc {
        name: String,
        body: Option<String>,
        #[arg(long, value_name = "DIR")]
        group: Option<std::path::PathBuf>,
    },
    /// Print every ask and to-do in a group's briefing and docs as JSON,
    /// each with the page it's on, its id, and the mark an answer to it is
    /// recorded against. For Rig, which records answers given outside the
    /// window and lists open asks on its board. Repeat `--group` to read
    /// several groups in one call; each ask names its group, and a group that
    /// can't be read is listed under `errors` rather than failing the rest.
    /// DIR defaults to `$RIG_BASEDIR`.
    Asks {
        #[arg(long, value_name = "DIR")]
        group: Vec<std::path::PathBuf>,
    },
    /// Bring the tour into view, optionally scrolled to a numbered SECTION.
    /// Sections are numbered from 1, matching the outline rail's badges.
    TourFocus { section: Option<usize> },
    /// Clear any active focus highlight and annotations in the running recto.
    Clear,
    /// Move the view: a change (a unique prefix will do), `layer:CHANGE` for
    /// the layer that change heads, or nothing for the whole stack. The web
    /// window follows it the way it follows focus.
    Lens { spec: Option<String> },
    /// Print the stamp for lines of the current diff as JSON: the change that
    /// owns them, the commit it is, the lines in that commit's tree, and
    /// their text. SPEC is `path:LINE` or `path:START-END`, new-side lines
    /// relative to the repository root. Exits 1 when the lines can't be
    /// stamped (a git repository, or lines that aren't there).
    Stamp {
        spec: String,
        /// The view the lines were read in: a change, or `layer:CHANGE`
        /// for a layer's head. Without it, the whole stack's head.
        #[arg(long)]
        at: Option<String>,
    },
    /// Control visibility of published threads, shared drafts, and private
    /// notes without affecting tour annotations.
    CommentVisibility {
        #[arg(value_enum, default_value_t = VisibilityAction::Toggle)]
        action: VisibilityAction,
    },
    /// Check that a recto is listening for this workspace.
    Ping,
    /// Fetch and open a GitHub PR in the running recto, selecting its exact
    /// base. LOCATOR is a full PR URL or `OWNER/REPO#NUMBER`.
    Pr { locator: String },
    /// Leave a private note for the local agent. SPEC is
    /// `path:LINE=body` or `path:START-END=body`. Notes accumulate; run
    /// this once per note.
    #[command(alias = "comment")]
    Note { spec: String },
    /// Read pending agent notes as agent-ready markdown. After acting, pass
    /// their stable ids with --ack to remove only those notes.
    #[command(alias = "comments")]
    Notes {
        #[arg(long, num_args = 1..)]
        ack: Vec<u64>,
    },
    /// Show the local review draft as JSON, in posting order. This is a
    /// non-consuming read and may be called throughout co-authoring.
    Review {
        /// Print the slate as the reader sees it, snippets included, instead
        /// of JSON.
        #[arg(long)]
        markdown: bool,
    },
    /// Show the review slate at one item: `summary`, or an inline draft's id.
    ReviewFocus { item: Option<String> },
    /// Set the review's verdict, or `unset` it.
    ReviewVerdict { verdict: VerdictArg },
    /// Add, revise, or delete the shared top-level review body. An empty BODY
    /// deletes the draft. --if-revision refuses the write unless the body is
    /// still at the revision you last read.
    ReviewBody {
        body: String,
        #[arg(long)]
        if_revision: Option<u64>,
    },
    /// Add or revise a shared public review comment. Without --id, INPUT is
    /// `path:LINE=body` or `path:START-END=body`. With --id, INPUT is the new
    /// body; an empty body deletes that draft, and --if-revision refuses the
    /// write unless the comment is still at the revision you last read.
    ReviewComment {
        #[arg(long)]
        id: Option<u64>,
        #[arg(long, requires = "id")]
        if_revision: Option<u64>,
        input: String,
    },
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub(crate) enum VisibilityAction {
    Show,
    Hide,
    Toggle,
}

#[derive(Subcommand, Debug)]
pub(crate) enum StateCommand {
    /// Remove the authored state associated with a workspace root.
    Forget {
        #[arg(long, value_name = "PATH")]
        workspace_root: std::path::PathBuf,
    },
}

/// The repositories directly under `dir`, by directory name.
pub(crate) fn group_repos(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter(|e| {
            crate::backend::repository_root(&e.path())
                .is_some_and(|root| e.path().canonicalize().is_ok_and(|p| p == root))
        })
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

/// Write a group tour. The group is a directory holding repositories, not a
/// repository itself, so a mistyped DIR is refused rather than quietly
/// becoming a group nobody's page asks for.
fn save_group_tour(dir: &Path, body: &str) -> i32 {
    save_group_doc(dir, body, "tour")
}

/// A group's directory: the one named, else the rig's.
fn group_dir(group: &Option<std::path::PathBuf>, what: &str) -> Option<std::path::PathBuf> {
    let dir = group
        .clone()
        .or_else(|| std::env::var_os("RIG_BASEDIR").map(std::path::PathBuf::from));
    if dir.is_none() {
        eprintln!(
            "recto: a {what} belongs to a group of repositories; pass --group DIR (outside a rig, RIG_BASEDIR isn't set)"
        );
    }
    dir
}

/// Read a document body from the argument, or from stdin when there is none.
fn read_body(body: &Option<String>, what: &str) -> Result<String> {
    use std::io::{IsTerminal, Read};
    if let Some(body) = body {
        return Ok(body.clone());
    }
    let mut stdin = io::stdin();
    if stdin.is_terminal() {
        return Err(anyhow!(
            "recto {what} needs a Markdown body as an argument or on stdin"
        ));
    }
    let mut buffer = String::new();
    stdin.read_to_string(&mut buffer)?;
    Ok(buffer)
}

/// Print groups' asks as one JSON document, each ask naming the group it
/// came from as given. A group with no state yet has no asks, which is an
/// answer; a group that can't be read is an error listed beside the rest, so
/// one bad directory doesn't hide every other group's asks.
fn print_asks(dirs: &[std::path::PathBuf]) -> i32 {
    let mut asks = Vec::new();
    let mut errors = Vec::new();
    for dir in dirs {
        let group = dir.display().to_string();
        let read = (|| -> Result<Vec<crate::serve::AskInfo>> {
            let canonical = dir.canonicalize().map_err(|e| anyhow!("{e}"))?;
            Ok(crate::serve::group_asks(&state::Store::load(
                &canonical, None,
            )?))
        })();
        match read {
            Ok(found) => asks.extend(found.into_iter().map(|a| crate::serve::GroupAsk {
                group: group.clone(),
                ask: a,
            })),
            Err(e) => errors.push(serde_json::json!({ "group": group, "error": format!("{e:#}") })),
        }
    }
    let mut doc = serde_json::json!({ "asks": asks });
    if !errors.is_empty() {
        doc["errors"] = serde_json::Value::Array(errors);
    }
    match serde_json::to_string(&doc) {
        Ok(json) => {
            println!("{json}");
            0
        }
        Err(error) => {
            eprintln!("recto: {error:#}");
            2
        }
    }
}

/// Save one of a group's documents: "brief", "tour", or any other name.
fn save_group_doc(dir: &Path, body: &str, name: &str) -> i32 {
    let brief = name == "brief";
    // Ok(Err) is a refusal (exit 1); Err is a failure to read or write (2).
    let result = (|| -> Result<std::result::Result<Vec<String>, String>> {
        let dir = match dir.canonicalize() {
            Ok(dir) => dir,
            Err(e) => return Ok(Err(format!("--group {}: {e}", dir.display()))),
        };
        if crate::backend::repository_root(&dir).is_some_and(|root| root == dir) {
            return Ok(Err(format!(
                "{} is a repository; drop --group to give it its own tour",
                dir.display()
            )));
        }
        let repos = group_repos(&dir);
        // A tour walks through code, so it needs repositories to quote. A
        // briefing or a doc doesn't: a rig that coordinates rather than codes
        // (a chief of staff) keeps them all the same.
        if repos.is_empty() && name == "tour" {
            return Ok(Err(format!(
                "{} holds no repositories to tour across",
                dir.display()
            )));
        }
        let body = match crate::assets::ingest(body.trim(), &std::env::current_dir()?) {
            Ok(body) => body,
            Err(e) => return Ok(Err(format!("{e:#}"))),
        };
        let mut store = state::Store::load(&dir, None)?;
        let fresh = crate::anchor::stamp_group_quotes(&dir, &repos, &body);
        let named = crate::anchor::quote_specs(&body);
        let body = (!body.is_empty()).then_some(body.as_str());
        if brief {
            store.set_brief(body);
        } else {
            store.set_doc(name, body);
        }
        store.stamp_quotes(fresh, &named);
        store.save()?;
        let _ = crate::assets::sweep();
        Ok(Ok(repos))
    })();
    match result {
        Ok(Ok(repos)) if repos.is_empty() => {
            eprintln!(
                "recto: saved the group {}; it holds no repositories, so it has no code to quote",
                if brief {
                    "briefing".to_string()
                } else {
                    format!("doc {name:?}")
                }
            );
            0
        }
        Ok(Ok(repos)) => {
            eprintln!(
                "recto: saved the group {} across {}; quote paths start with one of those",
                match name {
                    "brief" => "briefing".to_string(),
                    "tour" => "tour".to_string(),
                    other => format!("doc {other:?}"),
                },
                repos.join(", ")
            );
            0
        }
        Ok(Err(refusal)) => {
            eprintln!("recto: {refusal}");
            1
        }
        Err(error) => {
            eprintln!("recto: {error:#}");
            2
        }
    }
}

/// Stamp lines of the current diff for a caller outside Recto, such as Rig
/// keeping the comments sent from its window attached to their lines.
fn print_stamp(spec: &str, at: Option<&str>) -> i32 {
    let (path, start, end) = parse_pathspec(spec);
    let Some(start) = start else {
        eprintln!("recto: stamp takes path:LINE or path:START-END");
        return 2;
    };
    let end = end.unwrap_or(start).max(start);
    let backend = match crate::backend::detect_backend() {
        Ok(backend) => backend,
        Err(e) => {
            eprintln!("recto: {e:#}");
            return 2;
        }
    };
    let Some(lens) = crate::serve::view_lens(backend.as_ref(), at.unwrap_or("")) else {
        eprintln!("recto: {} names no change here", at.unwrap_or(""));
        return 1;
    };
    match crate::anchor::Resolver::new(backend.as_ref()).stamp(&lens, path, start, end) {
        Some(stamp) => match serde_json::to_string(&stamp) {
            Ok(json) => {
                println!("{json}");
                0
            }
            Err(e) => {
                eprintln!("recto: {e}");
                2
            }
        },
        None => {
            eprintln!("recto: {spec} can't be stamped here");
            1
        }
    }
}

/// Write a tour with no viewer running, holding it to the rule a viewer
/// applies: a new tour against an attached PR is refused while the workspace
/// isn't at that PR's head. Taking a tour down is always allowed.
fn save_tour_offline(body: &str) -> i32 {
    let result = (|| -> Result<Option<String>> {
        let backend = crate::backend::detect_backend()?;
        let mut store = state::Store::load(backend.root(), None)?;
        let body = body.trim();
        if !body.is_empty()
            && let Some(pr) = store.pull_request()
        {
            let revision = backend.workspace_revision().map_err(|error| {
                anyhow!(
                    "could not verify the live workspace revision before targeting the attached review: {error}"
                )
            })?;
            if !pr.head_oid.eq_ignore_ascii_case(&revision) {
                return Ok(Some(format!(
                    "stale review: attached head {} does not match workspace revision {revision}; refresh the review before laying down a tour",
                    pr.head_oid
                )));
            }
        }
        store.set_tour((!body.is_empty()).then_some(body));
        let located = crate::anchor::locate_quotes(body);
        let named: Vec<String> = located.iter().map(|(spec, ..)| spec.clone()).collect();
        store.stamp_quotes(
            crate::anchor::stamp_quotes(
                backend.as_ref(),
                &crate::anchor::Lens::range(backend.as_ref()),
                &located,
            ),
            &named,
        );
        store.save()?;
        let _ = crate::assets::sweep();
        Ok(None)
    })();
    match result {
        Ok(None) => {
            eprintln!("recto: no viewer running; saved the tour for the next one and the web view");
            0
        }
        Ok(Some(refusal)) => {
            eprintln!("recto: {refusal}");
            1
        }
        Err(error) => {
            eprintln!("recto: {error:#}");
            2
        }
    }
}

/// Run a client subcommand against the workspace's running recto. Returns the
/// process exit code: 0 on `{"ok":true}`, 1 on a refused request (e.g. target
/// not in the diff), 2 when we couldn't reach a recto at all.
pub(crate) fn run_client(command: ClientCommand) -> i32 {
    if let ClientCommand::Serve { socket } = &command {
        return crate::serve::run(socket.clone());
    }
    if let ClientCommand::State { command } = &command {
        return run_state_command(command);
    }
    if let ClientCommand::Stamp { spec, at } = &command {
        return print_stamp(spec, at.as_deref());
    }
    if let ClientCommand::Asks { group } = &command {
        let dirs = if group.is_empty() {
            match group_dir(&None, "page") {
                Some(dir) => vec![dir],
                None => return 2,
            }
        } else {
            group.clone()
        };
        return print_asks(&dirs);
    }
    if let ClientCommand::Doc { name, body, group } = &command {
        let valid = !name.is_empty()
            && name
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
        if !valid || name == "brief" {
            eprintln!(
                "recto: a doc name is lowercase letters, digits and dashes, and \"brief\" is the briefing's (recto brief)"
            );
            return 2;
        }
        let Some(dir) = group_dir(group, "doc") else {
            return 2;
        };
        return match read_body(body, "doc") {
            Ok(body) => save_group_doc(&dir, &body, name),
            Err(e) => {
                eprintln!("recto: {e}");
                2
            }
        };
    }
    if let ClientCommand::Brief { body, group } = &command {
        let Some(dir) = group_dir(group, "briefing") else {
            return 2;
        };
        return match read_body(body, "brief") {
            Ok(body) => save_group_doc(&dir, &body, "brief"),
            Err(e) => {
                eprintln!("recto: {e}");
                2
            }
        };
    }
    if let ClientCommand::Tour {
        group: Some(dir), ..
    } = &command
    {
        return match build_request(&command) {
            Ok(link::Request::Tour { body }) => save_group_tour(dir, &body),
            Ok(_) => 2,
            Err(e) => {
                eprintln!("recto: {e}");
                2
            }
        };
    }
    let socket = match link::socket_for_cwd() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("recto: {e}");
            // A tour aimed at a directory of repositories is almost certainly
            // meant for the group; say how instead of leaving a bare refusal.
            if matches!(command, ClientCommand::Tour { .. })
                && let Ok(cwd) = std::env::current_dir()
                && !group_repos(&cwd).is_empty()
            {
                eprintln!(
                    "recto: this directory holds repositories; `recto tour --group .` lays down a tour across them"
                );
            }
            return 2;
        }
    };
    let request = match build_request(&command) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("recto: {e}");
            return 2;
        }
    };
    // A tour's images are copied in here, before it reaches either a viewer or
    // the store, so both see the same rewritten body.
    let request = match request {
        link::Request::Tour { body } => {
            match std::env::current_dir()
                .map_err(anyhow::Error::from)
                .and_then(|cwd| crate::assets::ingest(&body, &cwd))
            {
                Ok(body) => link::Request::Tour { body },
                Err(e) => {
                    eprintln!("recto: {e:#}");
                    return 1;
                }
            }
        }
        other => other,
    };
    // Both of these move the range, and both do it asynchronously. Hiding that
    // in the client keeps the next companion command from racing the old diff.
    // `base` knows the revision it asked for; `pr` derives its base from the
    // PR, so its target has to come back from the viewer.
    let retarget = match &command {
        // A reset's target is whatever the viewer falls back to, so it's read
        // off the load it reports, as for `pr`.
        ClientCommand::Base { revision, .. } => Some(revision.as_deref()),
        ClientCommand::Pr { .. } => Some(None),
        _ => None,
    };
    // A tour is authored state, not a view command, so it doesn't need a
    // viewer: with none listening it goes straight to the durable store, where
    // the next viewer and `recto serve` both read it.
    // Focus and clear are the same: with no TUI, the web view is the viewer.
    if std::os::unix::net::UnixStream::connect(&socket).is_err() {
        match &request {
            link::Request::Tour { body } => return save_tour_offline(body),
            link::Request::Focus { path, start, end } => {
                return crate::serve::save_focus_offline(path, *start, *end);
            }
            link::Request::Clear => return crate::serve::save_clear_offline(),
            link::Request::Lens { spec } => return crate::serve::save_lens_offline(spec),
            link::Request::SetBase { revision } => {
                return crate::serve::save_base_offline(Some(revision));
            }
            link::Request::ResetBase => return crate::serve::save_base_offline(None),
            link::Request::ReviewFocus { id } => return crate::serve::review_focus_offline(*id),
            _ => {}
        }
    }
    // Review drafts too: the web window shows them, so with no viewer the
    // store takes the write and answers as a viewer would.
    let offline = (std::os::unix::net::UnixStream::connect(&socket).is_err())
        .then(|| crate::serve::review_offline(&request))
        .flatten();
    let reply = match offline {
        Some(resp) => Ok(resp),
        None => link::send(&socket, &request),
    };
    match reply {
        Ok(resp) if resp.ok => {
            if let Some(requested) = retarget {
                // A live TUI returns its status so this client can wait for the
                // asynchronous diff load. An editor-handoff response has no
                // status because the main loop cannot load until it resumes;
                // its note makes that deferral explicit instead.
                if let Some(status) = resp.status
                    && let Err((code, error)) = wait_for_range(&socket, requested, status)
                {
                    eprintln!("recto: {error}");
                    return code;
                }
                if let Some(note) = resp.note {
                    eprintln!("recto: {note}");
                }
                return 0;
            }
            // Status (from `ping`) is the machine-readable payload: emit it as
            // JSON on stdout, keeping human notes on stderr so a script can read
            // one without the other.
            if let Some(status) = &resp.status {
                match serde_json::to_string_pretty(status) {
                    Ok(json) => println!("{json}"),
                    Err(e) => {
                        eprintln!("recto: could not encode status: {e}");
                        return 2;
                    }
                }
            }
            // A note read's payload is markdown on stdout, so it can be piped
            // straight into a prompt. An empty read writes nothing there —
            // "no comments" belongs on stderr with the other asides.
            if let Some(comments) = &resp.comments {
                if comments.is_empty() {
                    eprintln!("recto: no agent notes pending");
                } else {
                    print!("{}", render_agent_notes_markdown(comments));
                }
            }
            if let Some(draft) = &resp.review_draft
                && matches!(command, ClientCommand::Review { markdown: true })
            {
                print!("{}", render_review_markdown(draft));
            } else if let Some(draft) = &resp.review_draft {
                match serde_json::to_string_pretty(draft) {
                    Ok(json) => println!("{json}"),
                    Err(e) => {
                        eprintln!("recto: could not encode review draft: {e}");
                        return 2;
                    }
                }
            }
            if let Some(note) = resp.note {
                eprintln!("recto: {note}");
            }
            0
        }
        Ok(resp) => {
            // A refused draft write carries the draft as it stands, so the
            // writer can start from it rather than read it back separately.
            if let Some(draft) = &resp.review_draft
                && let Ok(json) = serde_json::to_string_pretty(draft)
            {
                println!("{json}");
            }
            eprintln!(
                "recto: {}",
                resp.error.unwrap_or_else(|| "request refused".into())
            );
            1
        }
        Err(e) => {
            eprintln!("recto: {e}");
            2
        }
    }
}

fn run_state_command(command: &StateCommand) -> i32 {
    let result = match command {
        StateCommand::Forget { workspace_root } => state::forget(workspace_root),
    };
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("recto: {error}");
            2
        }
    }
}

/// Wait until a live viewer has installed the requested range. Retargets start
/// a background load so the TUI stays responsive; hiding that detail in the CLI
/// keeps the next companion command from racing the old diff.
///
/// `revision` is what the caller asked for, when it named one. `recto pr`
/// names no revision, so its target is read off the load the viewer reports
/// having started; nothing in flight there means the attach wanted a range
/// that was already on screen.
fn wait_for_range(
    socket: &Path,
    revision: Option<&str>,
    mut status: link::Status,
) -> std::result::Result<(), (i32, String)> {
    let target = match revision {
        Some(revision) => revision.to_string(),
        None => match status.loading_base.clone() {
            Some(base) => base,
            None => return Ok(()),
        },
    };
    let revision = target.as_str();
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if status.scope == "range" && status.base == revision && status.loading_base.is_none() {
            return Ok(());
        }

        match status.loading_base.as_deref() {
            Some(base) if base == revision => {}
            Some(base) => {
                return Err((
                    1,
                    format!("base retarget to {revision} was superseded by {base}"),
                ));
            }
            None => {
                return Err((
                    1,
                    status.load_error.unwrap_or_else(|| {
                        format!("base retarget to {revision} did not reach the current diff")
                    }),
                ));
            }
        }

        if Instant::now() >= deadline {
            return Err((1, format!("timed out loading base {revision}")));
        }
        std::thread::sleep(Duration::from_millis(50));
        let response = link::send(socket, &link::Request::Ping)
            .map_err(|error| (2, format!("could not check base retarget: {error}")))?;
        if !response.ok {
            return Err((
                1,
                format!(
                    "could not check base retarget: {}",
                    response.error.unwrap_or_else(|| "request refused".into())
                ),
            ));
        }
        status = response.status.ok_or_else(|| {
            (
                2,
                "could not check base retarget: recto ping returned no status".into(),
            )
        })?;
    }
}

/// Turn a CLI subcommand into a wire [`link::Request`], normalizing focus paths
/// to workspace-root-relative so the agent can pass whatever form it used.
fn build_request(command: &ClientCommand) -> Result<link::Request> {
    match command {
        ClientCommand::State { .. }
        | ClientCommand::Serve { .. }
        | ClientCommand::Stamp { .. }
        | ClientCommand::Brief { .. }
        | ClientCommand::Asks { .. }
        | ClientCommand::Doc { .. } => {
            Err(anyhow!("this command does not use the workspace socket"))
        }
        ClientCommand::Base {
            revision: Some(revision),
            ..
        } => Ok(link::Request::SetBase {
            revision: revision.clone(),
        }),
        ClientCommand::Base { revision: None, .. } => Ok(link::Request::ResetBase),
        ClientCommand::Ping => Ok(link::Request::Ping),
        ClientCommand::Pr { locator } => Ok(link::Request::AttachPr {
            pull_request: Box::new(github::fetch_pull_request(locator)?),
        }),
        ClientCommand::Tour { body, .. } => {
            use std::io::{IsTerminal, Read};
            let body = match body {
                Some(body) => body.clone(),
                None => {
                    // A tour document is far too long to be comfortable as an
                    // argument, so a pipe is the expected shape. Refuse rather
                    // than block forever when nothing is piped in.
                    let mut stdin = io::stdin();
                    if stdin.is_terminal() {
                        return Err(anyhow!(
                            "recto tour needs a Markdown body as an argument or on stdin"
                        ));
                    }
                    let mut buffer = String::new();
                    stdin.read_to_string(&mut buffer)?;
                    buffer
                }
            };
            Ok(link::Request::Tour { body })
        }
        ClientCommand::TourFocus { section } => Ok(link::Request::TourFocus { section: *section }),
        ClientCommand::Clear => Ok(link::Request::Clear),
        ClientCommand::Lens { spec } => Ok(link::Request::Lens {
            spec: spec.clone().unwrap_or_default(),
        }),
        ClientCommand::CommentVisibility { action } => Ok(link::Request::CommentVisibility {
            visible: match action {
                VisibilityAction::Show => Some(true),
                VisibilityAction::Hide => Some(false),
                VisibilityAction::Toggle => None,
            },
        }),
        ClientCommand::Focus { pathspec } => {
            let (raw_path, start, end) = parse_pathspec(pathspec);
            let cwd = std::env::current_dir()?;
            let root = link::workspace_root(&cwd)
                .ok_or_else(|| anyhow!("not inside a jj or git repository"))?;
            Ok(link::Request::Focus {
                path: normalize_path(&cwd, &root, raw_path),
                start,
                end,
            })
        }
        ClientCommand::Annotate { specs } => {
            let cwd = std::env::current_dir()?;
            let root = link::workspace_root(&cwd)
                .ok_or_else(|| anyhow!("not inside a jj or git repository"))?;
            let sites = specs
                .iter()
                .map(|spec| {
                    let (pathspec, label) = spec
                        .split_once('=')
                        .ok_or_else(|| anyhow!("missing `=label` in annotate spec: {spec}"))?;
                    let (raw_path, start, end) = parse_pathspec(pathspec);
                    let start =
                        start.ok_or_else(|| anyhow!("missing `:LINE` in annotate spec: {spec}"))?;
                    Ok(link::Site {
                        path: normalize_path(&cwd, &root, raw_path),
                        start,
                        end,
                        label: label.to_string(),
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            Ok(link::Request::Annotate { sites })
        }
        ClientCommand::Notes { ack } if ack.is_empty() => Ok(link::Request::ReadAgentNotes),
        ClientCommand::Notes { ack } => {
            Ok(link::Request::AcknowledgeAgentNotes { ids: ack.clone() })
        }
        ClientCommand::Review { .. } => Ok(link::Request::ReviewDraft),
        ClientCommand::ReviewFocus { item } => {
            let id = match item.as_deref() {
                None | Some("summary") => None,
                Some(raw) => Some(raw.parse::<u64>().map_err(|_| {
                    anyhow!("review-focus takes `summary` or a draft id, not {raw}")
                })?),
            };
            Ok(link::Request::ReviewFocus { id })
        }
        ClientCommand::ReviewVerdict { verdict } => Ok(link::Request::ReviewVerdict {
            verdict: match verdict {
                VerdictArg::Approve => Some(link::Verdict::Approve),
                VerdictArg::RequestChanges => Some(link::Verdict::RequestChanges),
                VerdictArg::Comment => Some(link::Verdict::Comment),
                VerdictArg::Unset => None,
            },
        }),
        ClientCommand::ReviewBody { body, if_revision } => Ok(link::Request::ReviewDraftBody {
            body: body.clone(),
            if_revision: *if_revision,
        }),
        ClientCommand::ReviewComment {
            id: Some(id),
            if_revision,
            input,
        } => Ok(link::Request::ReviewDraftComment {
            id: Some(*id),
            path: None,
            start: None,
            end: None,
            body: input.clone(),
            if_revision: *if_revision,
        }),
        ClientCommand::ReviewComment {
            id: None, input, ..
        } => {
            let (pathspec, body) = input
                .split_once('=')
                .ok_or_else(|| anyhow!("missing `=body` in review-comment input: {input}"))?;
            let (raw_path, start, end) = parse_pathspec(pathspec);
            let start =
                start.ok_or_else(|| anyhow!("missing `:LINE` in review-comment input: {input}"))?;
            let cwd = std::env::current_dir()?;
            let root = link::workspace_root(&cwd)
                .ok_or_else(|| anyhow!("not inside a jj or git repository"))?;
            Ok(link::Request::ReviewDraftComment {
                id: None,
                path: Some(normalize_path(&cwd, &root, raw_path)),
                start: Some(start),
                end,
                body: body.to_string(),
                if_revision: None,
            })
        }
        ClientCommand::Note { spec } => {
            let (pathspec, body) = spec
                .split_once('=')
                .ok_or_else(|| anyhow!("missing `=body` in note spec: {spec}"))?;
            let (raw_path, start, end) = parse_pathspec(pathspec);
            let start = start.ok_or_else(|| anyhow!("missing `:LINE` in note spec: {spec}"))?;
            let cwd = std::env::current_dir()?;
            let root = link::workspace_root(&cwd)
                .ok_or_else(|| anyhow!("not inside a jj or git repository"))?;
            Ok(link::Request::AgentNote {
                path: normalize_path(&cwd, &root, raw_path),
                start,
                end,
                body: body.to_string(),
            })
        }
    }
}

/// Format a pending note set as the markdown an agent reads. Each note leads
/// with its number and `path:line`, then quotes the diff rows it points at, so
/// the agent can act without re-opening the file — and so the note still makes
/// sense after its own edits have moved those line numbers.
/// The slate as the reader sees it on the Review tab: verdict, summary, then
/// each inline draft with its snippet, in posting order. This is for reading
/// it back, not for posting: the JSON is the payload.
fn render_review_markdown(draft: &link::ReviewDraft) -> String {
    let pr = &draft.pull_request;
    let verdict = draft.verdict.map_or("unset", link::Verdict::label);
    let mut out = format!(
        "# Review of {}#{}\n\nHead `{}` · verdict: {verdict} · {} inline comment{}\n",
        pr.repository,
        pr.number,
        pr.head_oid,
        draft.comments.len(),
        if draft.comments.len() == 1 { "" } else { "s" }
    );
    out.push_str("\n## Summary\n\n");
    match &draft.body {
        Some(body) => out.push_str(&format!("{}\n", body.body)),
        None => out.push_str("No summary yet.\n"),
    }
    for (i, c) in draft.comments.iter().enumerate() {
        let span = if c.end > c.start {
            format!("{}-{}", c.start, c.end)
        } else {
            c.start.to_string()
        };
        out.push_str(&format!(
            "\n## ✎{} {}:{} (id {}, revision {})\n",
            i + 1,
            c.path,
            span,
            c.id,
            c.revision
        ));
        match &c.snippet {
            Some(rows) => {
                out.push_str(&format!("\n```{}\n", ext_for_path(&c.path)));
                for r in rows {
                    let mark = if r.commented { '>' } else { ' ' };
                    match r.line {
                        Some(n) => out.push_str(&format!("{mark}{n:>5} {} {}\n", r.sign, r.text)),
                        None => out.push_str(&format!("{mark}      {} {}\n", r.sign, r.text)),
                    }
                }
                out.push_str("```\n");
            }
            None => out.push_str("\nNot in this diff: re-anchor or delete before posting.\n"),
        }
        out.push_str(&format!("\n{}\n", c.body));
    }
    out
}

fn render_agent_notes_markdown(comments: &[link::AgentNote]) -> String {
    let mut out = format!("# Agent notes ({})\n\n", comments.len());
    out.push_str(
        "Private notes the user left for the local agent on the current diff. Reading does not \
         remove them. Line numbers are new-side; `>` \
         marks the lines a note points at.\n",
    );
    for c in comments {
        let span = if c.end > c.start {
            format!("{}-{}", c.start, c.end)
        } else {
            c.start.to_string()
        };
        out.push_str(&format!(
            "\n## {}. {}:{}\n\n{}\n",
            c.n, c.path, span, c.body
        ));
        let Some(rows) = &c.snippet else { continue };
        out.push_str(&format!("\n```{}\n", ext_for_path(&c.path)));
        for r in rows {
            let mark = if r.commented { '>' } else { ' ' };
            match r.line {
                Some(n) => out.push_str(&format!("{mark}{n:>5} {} {}\n", r.sign, r.text)),
                None => out.push_str(&format!("{mark}      {} {}\n", r.sign, r.text)),
            }
        }
        out.push_str("```\n");
    }
    let ids = comments
        .iter()
        .map(|comment| comment.id.to_string())
        .collect::<Vec<_>>()
        .join(" ");
    out.push_str(&format!(
        "\nAfter acting on every note above, acknowledge exactly this set with:\n\n    recto notes --ack {ids}\n"
    ));
    out
}

/// Resolve `raw` (absolute or cwd-relative) to a path relative to the workspace
/// root, matching the form the backend reports in `FileChange::path`. Falls back
/// to the input unchanged if it can't be placed under the root.
fn normalize_path(cwd: &Path, root: &Path, raw: &str) -> String {
    let p = Path::new(raw);
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        cwd.join(p)
    };
    let abs = abs.canonicalize().unwrap_or(abs);
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    abs.strip_prefix(&root)
        .map(|r| r.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| raw.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_attach_that_moved_no_base_finishes_without_polling() {
        use std::sync::Arc;

        use crate::app::App;
        use crate::highlight::Highlighter;
        use crate::testing::TestBackend;

        // `pr` names no revision, so its target is whatever load the viewer
        // started. An attach whose base was already on screen starts none, and
        // the wait has to finish there instead of polling a socket for a
        // retarget that will never arrive.
        let app = App::load(Arc::new(TestBackend::new()), Highlighter::new(), None, None).unwrap();
        let status = app.status();
        assert!(status.loading_base.is_none());
        assert!(wait_for_range(Path::new("/nonexistent.sock"), None, status).is_ok());
    }

    #[test]
    fn base_command_carries_the_revision() {
        let request = build_request(&ClientCommand::Base {
            revision: Some("@--".into()),
            reset: false,
        })
        .unwrap();

        assert!(matches!(
            request,
            link::Request::SetBase { revision } if revision == "@--"
        ));
        let reset = build_request(&ClientCommand::Base {
            revision: None,
            reset: true,
        })
        .unwrap();
        assert!(matches!(reset, link::Request::ResetBase));
    }

    #[test]
    fn if_revision_rides_along_on_revisions_only() {
        #[derive(clap::Parser)]
        struct Client {
            #[command(subcommand)]
            command: ClientCommand,
        }
        let parse = |args: &[&str]| {
            <Client as clap::Parser>::try_parse_from(
                std::iter::once("recto").chain(args.iter().copied()),
            )
            .map(|client| client.command)
        };
        let command = parse(&[
            "review-comment",
            "--id",
            "7",
            "--if-revision",
            "2",
            "new body",
        ])
        .unwrap();
        assert!(matches!(
            build_request(&command).unwrap(),
            link::Request::ReviewDraftComment {
                id: Some(7),
                if_revision: Some(2),
                ..
            }
        ));
        assert!(
            parse(&["review-comment", "--if-revision", "2", "a.rs:1=x"]).is_err(),
            "a new comment has no revision to check"
        );
    }

    #[test]
    fn the_markdown_slate_reads_in_posting_order() {
        let draft = link::ReviewDraft {
            pull_request: link::PullRequestRef {
                repository: "owner/repo".into(),
                number: 42,
                head_oid: "abc123".into(),
            },
            verdict: Some(link::Verdict::Approve),
            body: Some(link::DraftReviewBody {
                body: "Nice.\n\n--p+🤖".into(),
                last_editor: link::DraftEditor::User,
                revision: 2,
            }),
            comments: vec![
                link::DraftReviewComment {
                    pin: Default::default(),
                    id: 9,
                    path: "src/a.rs".into(),
                    start: 3,
                    end: 4,
                    body: "🤖 Tighten this.".into(),
                    last_editor: link::DraftEditor::Agent,
                    revision: 1,
                    snippet: Some(vec![link::SnippetRow {
                        line: Some(3),
                        sign: '+',
                        text: "let x = 1;".into(),
                        commented: true,
                    }]),
                },
                link::DraftReviewComment {
                    pin: Default::default(),
                    id: 2,
                    path: "gone.rs".into(),
                    start: 1,
                    end: 1,
                    body: "Stranded.".into(),
                    last_editor: link::DraftEditor::User,
                    revision: 1,
                    snippet: None,
                },
            ],
        };
        let out = render_review_markdown(&draft);
        assert!(out.contains("verdict: approve"));
        let summary = out.find("--p+🤖").unwrap();
        let first = out.find("## ✎1 src/a.rs:3-4 (id 9, revision 1)").unwrap();
        let second = out.find("## ✎2 gone.rs:1").unwrap();
        assert!(summary < first && first < second);
        assert!(out.contains(">    3 + let x = 1;"));
        assert!(out.contains("Not in this diff"));
    }

    #[test]
    fn review_body_command_preserves_markdown() {
        let request = build_request(&ClientCommand::ReviewBody {
            body: "## Summary\n\nLooks good.".into(),
            if_revision: None,
        })
        .unwrap();

        assert!(matches!(
            request,
            link::Request::ReviewDraftBody { body, .. }
                if body == "## Summary\n\nLooks good."
        ));
    }

    #[test]
    fn comment_visibility_command_maps_show_hide_and_toggle() {
        let request = |action| build_request(&ClientCommand::CommentVisibility { action }).unwrap();
        assert!(matches!(
            request(VisibilityAction::Show),
            link::Request::CommentVisibility {
                visible: Some(true)
            }
        ));
        assert!(matches!(
            request(VisibilityAction::Hide),
            link::Request::CommentVisibility {
                visible: Some(false)
            }
        ));
        assert!(matches!(
            request(VisibilityAction::Toggle),
            link::Request::CommentVisibility { visible: None }
        ));
    }

    #[test]
    fn notes_ack_command_carries_stable_ids() {
        assert!(matches!(
            build_request(&ClientCommand::Notes { ack: vec![] }).unwrap(),
            link::Request::ReadAgentNotes
        ));
        let request = build_request(&ClientCommand::Notes { ack: vec![4, 5] }).unwrap();
        assert!(matches!(
            request,
            link::Request::AcknowledgeAgentNotes { ids } if ids == [4, 5]
        ));
    }

    /// The note markdown is the actual agent-facing contract: number and
    /// location first so a note is addressable, then the body, then the quoted
    /// rows with `>` on the ones being commented on.
    #[test]
    fn comment_markdown_quotes_the_span() {
        let md = render_agent_notes_markdown(&[link::AgentNote {
            id: 7,
            n: 1,
            path: "src/main.rs".into(),
            start: 42,
            end: 42,
            body: "why 3?".into(),
            snippet: Some(vec![
                link::SnippetRow {
                    line: Some(41),
                    sign: ' ',
                    text: "let a = 1;".into(),
                    commented: false,
                },
                link::SnippetRow {
                    line: None,
                    sign: '-',
                    text: "let b = 2;".into(),
                    commented: true,
                },
                link::SnippetRow {
                    line: Some(42),
                    sign: '+',
                    text: "let b = 3;".into(),
                    commented: true,
                },
            ]),
        }]);
        assert!(md.starts_with("# Agent notes (1)\n"));
        assert!(md.contains("## 1. src/main.rs:42\n\nwhy 3?\n"));
        assert!(md.contains("```rs\n"));
        assert!(md.contains("    41   let a = 1;\n"));
        assert!(md.contains(">      - let b = 2;\n"));
        assert!(md.contains(">   42 + let b = 3;\n"));
        assert!(md.contains("recto notes --ack 7"));
    }

    /// A range renders as `start-end`, and a comment whose span fell out of the
    /// diff still has to arrive — just without its quote.
    #[test]
    fn comment_markdown_handles_ranges_and_missing_snippets() {
        let md = render_agent_notes_markdown(&[link::AgentNote {
            id: 8,
            n: 2,
            path: "src/link.rs".into(),
            start: 10,
            end: 14,
            body: "extract this".into(),
            snippet: None,
        }]);
        assert!(md.contains("## 2. src/link.rs:10-14\n\nextract this\n"));
        assert!(!md.contains("```"));
    }
}
