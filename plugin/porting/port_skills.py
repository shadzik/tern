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
# Tern's logo. `npm run assets` in server/ writes it here from server/src/web/brand.ts.
LOGO = '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Tern" width="84" height="26" viewBox="0 0 356 110"><g transform="translate(0 11)"><path fill="#e5402f" d="M106 42C120 46 130 51 140 58.5C126 57 114 57 100 60Z"/><path fill="currentColor" d="M10 0C32 30 58 44 86 39C95 35 105 37 111 44C110.5 50 107 55 102 59C80 72 44 68 0 88C16 72 32 63 50 59C32 48 16 28 10 0Z"/></g><g transform="translate(172 44) scale(1.25) skewX(-10)" fill="none" stroke="currentColor" stroke-width="10"><path d="M11 0V33C11 42 15 46 23 46H29M0 16H28"/><path d="M37 31H70C70 21.5 63 14 53.5 14S37 21.5 37 31S44 47.5 53.5 47.5C60 47.5 65 44.5 68 40"/><path d="M84 11V51M84 33C84 21.5 91 15.5 102 16"/><path d="M113 11V51M113 31C113 21 119.5 14 128 14S142 20 142 29V51"/></g></svg>'

def new_header(m: "re.Match[str]") -> str:
    # Keep what follows the logo (separator + the #reportName span the script fills in).
    return ('<div class="brand"><b style="display:flex;color:var(--ink)">' + LOGO + "</b>"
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
