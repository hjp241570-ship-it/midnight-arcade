import posixpath
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOTS = {"games", "css", "js"}
JS_TYPES = {"", "module", "text/javascript", "application/javascript",
            "text/ecmascript", "application/ecmascript"}


def editable(name):
    parts = name.split("/")
    return (name == "index.html" or len(parts) > 1 and parts[0] in ROOTS) and all(
        part and not part.startswith(".") and "\\" not in part and ":" not in part
        and not any(ord(char) < 32 or ord(char) == 127 for char in part) for part in parts
    )


class Page(HTMLParser):
    def __init__(self, text):
        super().__init__(convert_charrefs=True)
        self.links = []
        self.scripts = []
        self.script = None
        self.feed(text)
        self.close()
        if self.script is not None:
            raise ValueError("unclosed script tag")

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        self.links.extend(value for key, value in attrs.items()
                          if key in {"href", "src"} and value and tag != "base")
        if tag == "script":
            script_type = (attrs.get("type") or "").split(";", 1)[0].strip().lower()
            self.script = [script_type == "module", []] if not attrs.get("src") and script_type in JS_TYPES else None

    def handle_data(self, data):
        if self.script is not None:
            self.script[1].append(data)

    def handle_endtag(self, tag):
        if tag == "script" and self.script is not None:
            module, lines = self.script
            self.scripts.append((module, "".join(lines)))
            self.script = None


def local_target(relative, url):
    split = urlsplit(url.strip())
    if split.scheme or split.netloc or not split.path:
        return None
    pathname = unquote(split.path)
    base = "" if pathname.startswith("/") else posixpath.dirname(relative)
    target = posixpath.normpath("/" + posixpath.join(base, pathname.lstrip("/"))).lstrip("/")
    if target == "." or not target:
        return "index.html"
    return target if target in ROOTS or editable(target) else None


def js_valid(text, modes):
    return any(subprocess.run(
        ["node", "--input-type=" + mode, "--check"], input=text.encode("utf-8"),
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
    ).returncode == 0 for mode in modes)


def site_issues(root):
    issues = set()
    homepage = root / "index.html"
    if not homepage.is_file() or homepage.is_symlink() or not homepage.stat().st_size:
        raise ValueError("index.html is missing or empty")
    homepage_text = homepage.read_text(encoding="utf-8-sig").lower()
    if "<html" not in homepage_text and "<!doctype" not in homepage_text:
        raise ValueError("index.html does not contain an HTML document")
    files = [homepage]
    for directory in ROOTS:
        files.extend((root / directory).rglob("*"))
    for file in files:
        relative = file.relative_to(root).as_posix()
        if file.is_symlink() or not file.is_file() or not editable(relative):
            continue
        extension = file.suffix.lower()
        if extension not in {".html", ".js", ".mjs"}:
            continue
        text = file.read_text(encoding="utf-8-sig")
        if extension != ".html":
            modes = ["module"] if extension == ".mjs" else ["commonjs", "module"]
            if not js_valid(text, modes):
                issues.add((relative, "invalid JavaScript"))
            continue
        try:
            page = Page(text)
        except ValueError:
            issues.add((relative, "unclosed inline script"))
            continue
        for link in page.links:
            try:
                target = local_target(relative, link)
            except ValueError:
                issues.add((relative, "malformed URL"))
                continue
            if target and not ((root / target).is_file() or (root / target / "index.html").is_file()):
                issues.add((relative, "missing local target " + target))
        for index, (module, script) in enumerate(page.scripts, start=1):
            if not js_valid(script, ["module" if module else "commonjs"]):
                issues.add((relative, f"invalid inline JavaScript #{index}"))
    return issues


def check_staged_paths():
    raw = subprocess.check_output(["git", "diff", "--cached", "--raw", "-z", "--no-renames"])
    fields = raw.rstrip(b"\0").split(b"\0") if raw else []
    for metadata, raw_name in zip(fields[::2], fields[1::2], strict=True):
        old_mode, new_mode, *_ = metadata[1:].split()
        if not editable(raw_name.decode("utf-8")) or {old_mode, new_mode} - {b"000000", b"100644", b"100755"}:
            raise ValueError("Patch contains a path or file type outside the static site scope")


def main():
    if sys.argv[1:] == ["--staged"]:
        check_staged_paths()
        return 0
    before, after = (site_issues(Path(root)) for root in sys.argv[1:])
    for relative, issue in sorted(after - before):
        print(f"Site validation failed: {relative}: {issue!r}", file=sys.stderr)
    if after - before:
        return 1
    print(f"Site validation passed ({len(before & after)} pre-existing issue(s) remain).")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Site validation failed: {error}", file=sys.stderr)
        sys.exit(1)
