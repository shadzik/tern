"""Port Otto Content Skills (MIT) to Tern: copy, rename tools, strip Otto branding, rebrand prose."""
import pathlib
import re
import shutil
import sys

SRC = pathlib.Path(sys.argv[1])
DST = pathlib.Path(sys.argv[2])
RULES = pathlib.Path(sys.argv[3]).read_text()
DROP = {"linkedin-post", "search-and-social"}
# Written for Tern, not taken from upstream: kept, only their copy of the rules is renewed.
OWN = {"reel-editor"}

DST.mkdir(parents=True, exist_ok=True)
for old in DST.iterdir():
    if old.name in OWN:
        (old / "rules.md").write_text(RULES)
    elif old.is_dir():
        shutil.rmtree(old)
    else:
        old.unlink()

HEADER_RE = re.compile(
    r'<a class="brand" href="https://ottowebmaster\.com"[^>]*>\s*<img class="mk"[^>]*>\s*<svg class="wm".*?</svg>(?P<rest>.*?)\s*</a>',
    re.S,
)
FOOTER_RE = re.compile(r"<footer>.*?</footer>", re.S)
def new_header(m: "re.Match[str]") -> str:
    # Keep what follows the logo (separator + the #reportName span the script fills in).
    return ('<div class="brand"><strong style="font-size:20px;font-weight:800;letter-spacing:.01em;color:var(--ink)">Tern</strong>'
            + m.group("rest") + "</div>")

def new_footer(old: str) -> str:
    # Keep the ids the template's script fills in (footSrc, foot); drop the Otto logo and links.
    has_src = 'id="footSrc"' in old
    has_foot = 'id="foot"' in old
    src = '<span id="footSrc" style="font-weight:400;color:var(--muted)"></span>' if has_src else ""
    foot = '<span><span id="foot"></span></span>' if has_foot else ""
    return f"<footer>\n    <span>Made with Tern{src}</span>\n    {foot}\n  </footer>"

TOOL_RENAMES = {
    "otto_list_workspaces": "tern_list_workspaces",
    "otto_list_connections": "tern_list_connections",
    "otto_connect_link": "tern_connect_link",
    "otto_schedule_list": "tern_schedule_list",
    "otto_schedule_move": "tern_schedule_move",
    "otto_schedule_cancel": "tern_schedule_cancel",
    "otto_health": "tern_health",
}

stats = {"files": 0, "skills": 0}
for skill in sorted(p for p in SRC.iterdir() if p.is_dir()):
    if skill.name in DROP:
        continue
    if skill.name in OWN:
        raise SystemExit(f"{skill.name}: upstream now has a skill with the name of one of ours")
    out = DST / skill.name
    out.mkdir()
    stats["skills"] += 1
    for f in sorted(skill.iterdir()):
        if f.name == "otto-rules.md":
            (out / "rules.md").write_text(RULES)
            continue
        text = f.read_text()
        if f.suffix == ".html":
            n_before = text.count("ottowebmaster.com")
            text, nh = HEADER_RE.subn(new_header, text)
            text, nf = FOOTER_RE.subn(lambda m: new_footer(m.group(0)), text)
            if n_before and (nh != 1 or nf != 1) and f.name != "slide-template.html":
                raise SystemExit(f"{f}: header {nh} footer {nf} replacements (expected 1 each)")
            # Unused logo styles.
            text = re.sub(r"\.brand \.mk\{[^}]*\}\n?", "", text)
            text = re.sub(r"\.brand \.wm\{[^}]*\}\n?", "", text)
            text = re.sub(r"footer img\{[^}]*\}\n?", "", text)
            text = re.sub(r"footer \.plug(:hover)?\{[^}]*\}\n?", "", text)
            # The footer script put a separator before the removed "Get Otto" link.
            text = text.replace("'Generated '+M.generated+' ·'", "'Generated '+M.generated")
            # Carousel preview chrome.
            text = text.replace(
                "<span>Made with Otto Content Skills · ottowebmaster.com</span><span>Preview only. Exported slides carry no Otto mark.</span>",
                "<span>Made with Tern</span><span>Preview only. Exported slides carry no mark.</span>",
            )
            text = text.replace("Carousel slide template (Otto Content Skills).", "Carousel slide template (Tern skills; adapted from Otto Content Skills, MIT).")
            text = text.replace("Otto Content Skills dashboard template.", "Tern skills dashboard template (adapted from Otto Content Skills, MIT).")
            text = text.replace("Otto Content Skills: reel breakdown template.", "Tern skills: reel breakdown template (adapted from Otto Content Skills, MIT).")
        for old, new in TOOL_RENAMES.items():
            text = text.replace(old, new)
        text = text.replace("otto-rules.md", "rules.md")
        text = text.replace("otto-data", "report-data")
        text = text.replace("threadUrl", "confirmUrl")
        text = text.replace("Made with Otto Content Skills", "Made with Tern")
        text = text.replace("Otto Content Skills", "Tern skills")
        # Prose: the product name.
        text = re.sub(r"\bOtto's\b", "Tern's", text)
        text = re.sub(r"\bOtto\b", "Tern", text)
        (out / f.name).write_text(text)
        stats["files"] += 1

print(stats)
