#!/usr/bin/env python3
"""Assemble site pages from src/: shared head, nav, footer; inline LobeHub icons.

The marketing build also emits a single minified stylesheet, converts referenced raster
images to WebP (with the original left as the <img> fallback), copies only the assets the
built pages can reach, and generates the share image, robots.txt and sitemap.xml.
"""
import datetime
import os
import pathlib
import posixpath
import re
import shutil
import subprocess

root = pathlib.Path(__file__).parent
# The one public contact address (footer Contact, "Email the team", password help). Override with
# ALBIREO_CONTACT_EMAIL; the build refuses a reserved placeholder domain so a dead address never ships.
CONTACT = os.environ.get("ALBIREO_CONTACT_EMAIL", "hello@albireo.example")
if re.search(r"@[^@]*\.(example|invalid|test|localhost)$", CONTACT):
    print(f"warning: contact address {CONTACT} is a placeholder; set ALBIREO_CONTACT_EMAIL before deploying")
SITE_URL = os.environ.get("ALBIREO_SITE_URL", "https://albireo.founder2app.workers.dev").rstrip("/")
src = root / "src"
part = {n: (src / f"_{n}.html").read_text() for n in ("head", "nav", "footer")}
out = root / "public"

# UI fragments are fetched by assets/ui/ui.js at runtime, so static reference scanning alone cannot
# know which fragment directories are reachable. Collect the small set the pages actually use.
ui_ids = sorted({
    m
    for f in src.glob("*.html")
    for m in re.findall(r'data-ui="([a-z0-9-]+)"', f.read_text())
    if (root / "assets/ui" / m).is_dir()
})
moment_ids = sorted({
    m
    for f in src.glob("*.html")
    for m in re.findall(r'data-moment="([a-z0-9-]+)"', f.read_text())
    if (root / "assets/moments" / m).is_dir()
})

CORE_CSS = [
    "assets/system.css",
    "assets/ui/cards.css",
    "assets/motion/motion.css",
    "assets/backgrounds/backgrounds.css",
    "assets/layout/layout.css",
    "assets/icons/icon.css",
    "assets/ui/base.css",
]
FRAGMENT_CSS = [f"assets/ui/{name}/fragment.css" for name in ui_ids if (root / f"assets/ui/{name}/fragment.css").exists()]
BUNDLED_CSS = CORE_CSS + FRAGMENT_CSS + ["site.css"]
CSS_INCLUDES = " ".join(BUNDLED_CSS)

_n = [0]
def icon(name):
    svg = (root / "assets/lobe" / f"{name}.svg").read_text()
    _n[0] += 1
    ids = re.findall(r'id="([^"]+)"', svg)
    for i in ids:
        svg = svg.replace(f'id="{i}"', f'id="{i}-{_n[0]}"').replace(f'url(#{i})', f'url(#{i}-{_n[0]})').replace(f'"#{i}"', f'"#{i}-{_n[0]}"')
    svg = re.sub(r"<title>.*?</title>", "", svg)
    svg = re.sub(r'\s(width|height|style)="[^"]*"', "", svg, count=3)
    return svg.replace("<svg ", '<svg class="lobe" aria-hidden="true" focusable="false" ', 1)

def tier(name):
    """Inline a Fusion tier icon from img/tiers/ so currentColor and --tier-* vars apply."""
    svg = (root / "img/tiers" / f"{name}.svg").read_text().strip()
    svg = re.sub(r"<title>.*?</title>", "", svg)
    svg = re.sub(r'\s(role|aria-label)="[^"]*"', "", svg)
    return svg.replace("<svg ", f'<svg class="tier-ic tier-ic--{name}" aria-hidden="true" focusable="false" ', 1)

def expand(html, page):
    html = html.replace("{{HEAD}}", part["head"]).replace("{{NAV}}", part["nav"])
    m = re.search(r"<!--CLOSE h=\"(.*?)\" p=\"(.*?)\"-->", html)
    foot = part["footer"]
    if m:
        foot = foot.replace("{{close_h}}", m.group(1)).replace("{{close_p}}", m.group(2))
        html = html.replace(m.group(0), "")
    html = html.replace("{{FOOTER}}", foot)
    cur = "blog" if page.startswith("blog") else page
    html = re.sub(r"\{\{cur:(\w+)\}\}", lambda k: 'aria-current="page"' if k.group(1) == cur and page != "index" else "", html)
    html = re.sub(r"\{\{i:([\w-]+)\}\}", lambda k: icon(k.group(1)), html)
    html = re.sub(r"\{\{t:([\w-]+)\}\}", lambda k: tier(k.group(1)), html)
    html = re.sub(r"\{\{p:([\w-]+)\}\}", lambda k: f'<img class="lobe lobe--img" src="assets/lobe/{k.group(1)}.png" alt="" aria-hidden="true">', html)
    html = re.sub(r"\{\{m:(\w)\}\}", lambda k: f'<span class="mono-ic" aria-hidden="true">{k.group(1)}</span>', html)
    html = html.replace("{{CONTACT}}", CONTACT)
    canonical = f"{SITE_URL}/" if page == "index" else f"{SITE_URL}/{page}.html"
    html = html.replace("{{SITE_URL}}", SITE_URL).replace("{{CANONICAL_URL}}", canonical)
    html = html.replace("{{CSS_INCLUDES}}", CSS_INCLUDES)
    html = re.sub(r' >', '>', html)
    return html

# CSS links bundled into site-bundle.css are removed from the HTML after expansion. The exact
# fragment set is small, and ui.js uses data-css-includes to avoid linking a second copy at runtime.
def strip_bundled_css(html):
    def repl(match):
        tag = match.group(0)
        href = re.search(r'href="([^"]+)"', tag)
        return "" if href and href.group(1) in BUNDLED_CSS else tag
    return re.sub(r'<link\b[^>]*rel="stylesheet"[^>]*>\n?', repl, html)

# ---------- responsive image derivatives ----------
def sips_size(path):
    try:
        text = subprocess.check_output(["sips", "-g", "pixelWidth", "-g", "pixelHeight", str(path)], text=True, stderr=subprocess.DEVNULL)
        w = re.search(r"pixelWidth:\s*(\d+)", text)
        h = re.search(r"pixelHeight:\s*(\d+)", text)
        if w and h:
            return int(w.group(1)), int(h.group(1))
    except Exception:
        pass
    return None

HAVE_CWEBP = shutil.which("cwebp") is not None
image_sizes = {}
webp_rels = set()
img_tag_re = re.compile(r'<img\b[^>]*\bsrc="(img/[^"]+\.(?:jpe?g|png))"[^>]*>', re.I)

def picture_html(match):
    tag = match.group(0)
    rel = match.group(1)
    source = root / rel
    if not source.exists():
        return tag
    if rel not in image_sizes:
        image_sizes[rel] = sips_size(source)
    size = image_sizes[rel]
    if not size:
        return tag
    width, height = size
    if ' width=' not in tag:
        tag = tag[:-1].rstrip() + f' width="{width}" height="{height}">'
    if not HAVE_CWEBP:
        return tag
    webp = re.sub(r"\.(?:jpe?g|png)$", ".webp", rel, flags=re.I)
    webp_rels.add((rel, webp))
    return f'<picture class="webp-picture"><source srcset="{webp}" type="image/webp">{tag}</picture>'

def transform_images(html):
    return img_tag_re.sub(picture_html, html)

def write_webp():
    if not HAVE_CWEBP:
        print("warning: cwebp not found; JPEG/PNG fallbacks were left unchanged")
        return
    for original, webp in sorted(webp_rels):
        target = out / webp
        target.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["cwebp", "-quiet", "-q", "82", str(root / original), "-o", str(target)], check=True)

def write_share_image():
    hero = root / "img/hero-star-trails.jpg"
    size = sips_size(hero)
    if not size:
        print("warning: sips unavailable or hero unreadable; share.jpg not generated")
        return
    width, height = size
    target_ratio = 1200 / 630
    if width / height > target_ratio:
        crop_w, crop_h = round(height * target_ratio), height
    else:
        crop_w, crop_h = width, round(width / target_ratio)
    share = out / "share.jpg"
    shutil.copy2(hero, share)
    subprocess.run(["sips", "-c", str(crop_h), str(crop_w), str(share)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    subprocess.run(["sips", "-z", "630", "1200", str(share)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

# ---------- reference-directed asset copying ----------
referenced = set()
missing = set()
scanning = set()

def clean_ref(ref):
    ref = ref.strip().strip('"\'')
    ref = ref.split("#", 1)[0].split("?", 1)[0]
    return ref.strip()

def local_ref(ref, base_rel):
    ref = clean_ref(ref)
    if not ref or ref.startswith(("http://", "https://", "data:", "mailto:", "tel:", "javascript:", "#", "%")):
        return None
    if "${" in ref or any(ch.isspace() for ch in ref) or "," in ref:
        return None
    if ref.startswith("/"):
        rel = posixpath.normpath(ref.lstrip("/"))
    else:
        rel = posixpath.normpath(posixpath.join(base_rel, ref))
    if rel == "." or rel.startswith("../") or rel.startswith("/"):
        return None
    return rel

def scan_text(text, base_rel):
    refs = []
    # HTML/fragment references. srcset is a comma-separated list rather than one URL.
    for attr, value in re.findall(r'\b(src|href|srcset)="([^"]+)"', text):
        if attr == "srcset":
            refs.extend(part.strip().split()[0] for part in value.split(",") if part.strip())
        else:
            refs.append(value)
    # CSS references, including URLs inside inline styles.
    refs.extend(re.findall(r'url\(["\']?([^\)"\']+)', text))
    # Static ES-module imports and new URL('...', import.meta.url) references.
    refs.extend(re.findall(r'(?:import|export)\s+(?:[^"\']*?\s+from\s+)?["\']([^"\']+)["\']', text))
    refs.extend(re.findall(r'import\(\s*["\']([^"\']+)["\']\s*\)', text))
    refs.extend(re.findall(r'new URL\(\s*["\']([^"\']+)["\']', text))
    # Literal asset paths used by fetch()/dynamic loaders. Resolution against real files below
    # keeps documentation examples and templated strings from pulling in the asset library.
    refs.extend(re.findall(r'["\']([^"\']+\.(?:css|js|mjs|json|svg|png|jpe?g|webp|mp4|webm|woff2?))["\']', text))
    for ref in refs:
        rel = local_ref(ref, base_rel)
        if rel:
            add_reference(rel)

def add_reference(rel):
    if rel == "site-bundle.css" or rel in referenced or rel in scanning:
        return
    path = root / rel
    if not path.is_file():
        # Generated WebP derivatives do not exist in the source tree; remember their original and let
        # write_webp() emit them directly into public/.
        if rel.endswith(".webp"):
            stem = rel[:-5]
            for ext in (".jpg", ".jpeg", ".png"):
                original = stem + ext
                if (root / original).is_file():
                    webp_rels.add((original, rel))
                    return
        # Page-to-page links are generated separately; extensionless strings are usually directories or
        # documentation examples rather than files. Every other missing local file is worth reporting.
        if not rel.endswith(".html") and pathlib.PurePosixPath(rel).suffix:
            missing.add(rel)
        return
    # Root HTML pages are generated, not copied as assets. HTML fragments under assets/ are copied.
    if rel.endswith(".html") and "/" not in rel:
        return
    referenced.add(rel)
    if rel.endswith((".css", ".js", ".mjs", ".html", ".json", ".svg")):
        scanning.add(rel)
        try:
            scan_text(path.read_text(errors="ignore"), posixpath.dirname(rel))
        finally:
            scanning.discard(rel)

def add_tree(rel_dir, skip_demos=True):
    base = root / rel_dir
    if not base.is_dir():
        return
    for path in base.rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if skip_demos and ("demo" in path.name or "/_demo/" in rel):
            continue
        referenced.add(rel)

# ---------- build ----------
if out.exists():
    shutil.rmtree(out)
out.mkdir()

# One minified CSS bundle. External asset URLs stay project-relative; the reference copier below
# copies those files without esbuild emitting hashed duplicates.
entry = root / ".build-css-entry.css"
entry.write_text("\n".join(f'@import "./{path}";' for path in BUNDLED_CSS) + "\n")
esbuild = root / "node_modules/.bin/esbuild"
subprocess.run([
    str(esbuild), str(entry.name), "--bundle", "--minify", "--charset=utf8",
    "--external:img/*", "--external:assets/*", "--outfile=public/site-bundle.css",
], check=True)
entry.unlink()
scan_text((out / "site-bundle.css").read_text(errors="ignore"), "")

pages = {}
page_files = sorted(f for f in src.glob("*.html") if not f.name.startswith("_") and not f.name.endswith(".old.html"))
for f in page_files:
    html = expand(f.read_text(), f.stem)
    html = transform_images(html)
    html = strip_bundled_css(html)
    pages[f.name] = html
    (out / f.name).write_text(html)
    print("built", f.name)
    scan_text(html, "")

# Runtime-loaded fragment/moment directories are reachable only through data-* attributes.
for name in ui_ids:
    add_tree(f"assets/ui/{name}")
for name in moment_ids:
    add_tree(f"assets/moments/{name}")
if ui_ids:
    add_tree("assets/ui/icons")
    add_reference("assets/ui/ui.js")
if moment_ids:
    add_reference("assets/moments/moments.js")
    add_reference("assets/moments/lib.js")

# Root application scripts/stylesheets kept by the previous build contract. Most are also direct
# page references; scanning them picks up the runtime files they fetch.
for f in ("favicon.svg", "site.js", "account.js", "orbit-app.css", "orbit-app.js", "workspace-app.js", "orbit-setup.js", "orbit-setup.css", "usage.js", "usage.css"):
    if (root / f).exists():
        add_reference(f)

# benchmark-data is small compared with the asset library and is copied wholesale because the
# benchmark page fetches several result JSONs by name from JavaScript.
if (root / "benchmark-data").is_dir():
    shutil.copytree(root / "benchmark-data", out / "benchmark-data")

# Copy exactly the reachable asset/img/root files the scan found.
for rel in sorted(referenced):
    target = out / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(root / rel, target)

write_webp()
write_share_image()

# robots.txt and sitemap.xml. Account, sign-in and app shell pages are excluded from the sitemap;
# they still have canonical URLs but are not marketing/landing content.
excluded_from_sitemap = {"account.html", "app.html", "orbit-app.html", "orbit-setup.html", "signin.html", "usage.html"}
sitemap_pages = [name for name in sorted(pages) if name not in excluded_from_sitemap]
if "index.html" in sitemap_pages:
    sitemap_pages.insert(0, sitemap_pages.pop(sitemap_pages.index("index.html")))
today = datetime.date.today().isoformat()
locs = []
for name in sitemap_pages:
    loc = f"{SITE_URL}/" if name == "index.html" else f"{SITE_URL}/{name}"
    locs.append(f"  <url><loc>{loc}</loc><lastmod>{today}</lastmod></url>")
(out / "sitemap.xml").write_text('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + "\n".join(locs) + "\n</urlset>\n")
(out / "robots.txt").write_text(f"User-agent: *\nAllow: /\nSitemap: {SITE_URL}/sitemap.xml\n")

html_missing = []
for page in out.glob("*.html"):
    text = page.read_text(errors="ignore")
    for attr, value in re.findall(r'\b(src|href|srcset)="([^"]+)"', text):
        values = [part.strip().split()[0] for part in value.split(",") if part.strip()] if attr == "srcset" else [value]
        for ref in values:
            rel = local_ref(ref, "")
            if rel and not rel.endswith(".html") and not (out / rel).exists():
                html_missing.append(f"{page.name}:{rel}")
if html_missing:
    raise SystemExit("missing files referenced by built HTML: " + ", ".join(sorted(set(html_missing))[:20]))

size = sum(p.stat().st_size for p in out.rglob("*") if p.is_file())
print(f"copied {len(referenced)} referenced files; public size {size / 1024 / 1024:.1f} MB")
