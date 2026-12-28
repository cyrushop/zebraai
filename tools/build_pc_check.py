#!/usr/bin/env python3
"""Build a single-file PC Price Check page that runs with no internet access.

Inlines app/pc-engine.js, app/pc-justification.js and app/pc-prep.js (and
app/price-list.js when it exists; it is git-ignored) into app/pc.html, drops
the Google Fonts link (the page falls back to system fonts) and the link to
the order check page, which is not part of the build.

SheetJS is left out by default: the SFDC PC list export is an HTML table and
the browser reads it without it. Pass --xlsx with a local copy of
xlsx.full.min.js to also read real .xlsx files.

Without --pc the output holds no customer data: the PC list is uploaded in the
browser. With --pc, the SFDC PC list export (.xls, an HTML table) is built in,
so the page opens with it loaded; a list uploaded later in that browser wins.
A file built with --pc holds customer data: keep it out of the repo.

Usage: python3 -I tools/build_pc_check.py OUT.html [--xlsx path/to/xlsx.full.min.js] [--pc PC_List.xls]
"""
import datetime
import html.parser
import json
import pathlib
import re
import sys

APP = pathlib.Path(__file__).resolve().parent.parent / 'app'
FONTS = ('<link rel="preconnect" href="https://fonts.googleapis.com">\n',
         '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500'
         '&family=IBM+Plex+Sans+Condensed:wght@500;600;700&family=IBM+Plex+Sans:wght@400;500;600&display=swap">\n')
LINK = '      <a class="btn" href="index.html" id="orderLink">Order Check</a>\n'
XLSX = '<script src="https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js"></script>\n'
SCRIPTS = ('pc-engine.js', 'pc-justification.js', 'pc-prep.js')
# The price list holds Zebra pricing and is git-ignored: inlined when app/price-list.js exists, left out otherwise.
PRICE_LIST = 'price-list.js'


def inline(js):
    if '</script' in js.lower():
        raise SystemExit('script contains </script; cannot inline it')
    return '<script>\n' + js + '\n</script>'


class _Table(html.parser.HTMLParser):
    """Cells of the first <table>, as text, like the page's own reader."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.rows, self.row, self.cell, self.depth, self.done = [], None, None, 0, False

    def handle_starttag(self, tag, attrs):
        if self.done:
            return
        if tag == 'table':
            self.depth += 1
        elif tag == 'tr' and self.depth:
            self.row = []
        elif tag in ('td', 'th') and self.row is not None:
            self.cell = []
        elif tag == 'br' and self.cell is not None:
            self.cell.append('\n')

    def handle_endtag(self, tag):
        if self.done:
            return
        if tag in ('td', 'th') and self.cell is not None:
            v = ''.join(self.cell).strip()
            self.row.append(v or None)
            self.cell = None
        elif tag == 'tr' and self.row is not None:
            self.rows.append(self.row)
            self.row = None
        elif tag == 'table':
            self.depth -= 1
            self.done = self.depth == 0 and bool(self.rows)

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)


def pc_embed(path):
    p = pathlib.Path(path)
    t = _Table()
    t.feed(p.read_bytes().decode('windows-1252', errors='replace'))
    if len(t.rows) < 2:
        raise SystemExit(p.name + ': no table found')
    # The export's file name carries its time, e.g. Cyrus_PC_List-2026-12-28-14-24-16.xls.
    m = re.search(r'(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})', p.name)
    when = datetime.datetime(*map(int, m.groups())) if m else datetime.datetime.fromtimestamp(p.stat().st_mtime)
    name = re.sub(r'^[0-9a-f]{8}-', '', p.name)
    data = json.dumps({'name': name, 'loadedAt': when.isoformat(), 'grid': t.rows}, ensure_ascii=False, separators=(',', ':'))
    data = data.replace('</', '<\\/')
    return '<script type="application/json" id="pcEmbed">' + data + '</script>\n', len(t.rows) - 1


def build(xlsx_path=None, pc_path=None):
    html = (APP / 'pc.html').read_text(encoding='utf-8')
    tags = [(part, '') for part in FONTS + (LINK,)]
    tags.append((XLSX, inline(pathlib.Path(xlsx_path).read_text(encoding='utf-8')) + '\n' if xlsx_path else ''))
    for name in SCRIPTS:
        tags.append(('<script src="%s"></script>' % name, inline((APP / name).read_text(encoding='utf-8'))))
    pl = APP / PRICE_LIST
    tags.append(('<script src="%s"></script>' % PRICE_LIST, inline(pl.read_text(encoding='utf-8')) if pl.exists() else ''))
    if pc_path:
        # The data goes just before the engine script, which the loop below inlines.
        emb, n = pc_embed(pc_path)
        print('built in %d PC rows from %s' % (n, pathlib.Path(pc_path).name))
        engine = '<script src="pc-engine.js"></script>'
        if html.count(engine) != 1:
            raise SystemExit('pc.html changed: cannot find ' + engine)
        html = html.replace(engine, emb + engine)
    for old, new in tags:
        if html.count(old) != 1:
            raise SystemExit('pc.html changed: cannot find ' + old.strip()[:80])
        html = html.replace(old, new)
    return html


if __name__ == '__main__':
    args = sys.argv[1:]
    xlsx = None
    if '--xlsx' in args:
        i = args.index('--xlsx')
        if i + 1 >= len(args):
            raise SystemExit(__doc__)
        xlsx = args[i + 1]
        del args[i:i + 2]
    pc = None
    if '--pc' in args:
        i = args.index('--pc')
        if i + 1 >= len(args):
            raise SystemExit(__doc__)
        pc = args[i + 1]
        del args[i:i + 2]
    if len(args) != 1:
        raise SystemExit(__doc__)
    pathlib.Path(args[0]).write_text(build(xlsx, pc), encoding='utf-8')
    print('wrote', args[0])
