# Re-porting the skills from upstream

`skills/` is generated from the Otto Content Skills pack (MIT). To pick up upstream changes:

```bash
git clone --depth 1 https://github.com/ottowebmaster/otto.git /tmp/otto-upstream
python3 -I porting/port_skills.py /tmp/otto-upstream/skills skills porting/rules.md
python3 -I porting/fixups.py skills
```

Run from the `plugin/` folder. `port_skills.py` replaces everything in `skills/` except Tern's own skills (`OWN` in the script,
currently `reel-editor`): edit `porting/rules.md`
(copied into every skill as `rules.md`) and `porting/fixups.py` rather than the generated files.
`fixups.py` stops with an error when an expected sentence is no longer in upstream, so wording
changes upstream are noticed instead of silently skipped. Afterwards check for leftover branding:

```bash
grep -rniE '\botto\b|otto_|ottowebmaster|islaintel' skills | grep -v 'adapted from Otto Content Skills, MIT'
```
