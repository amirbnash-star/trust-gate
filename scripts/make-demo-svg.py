"""Builds docs/demo.svg: an animated terminal replay of a real Trust Gate run (scores from the live test log).
Usage: python3 scripts/make-demo-svg.py [--static]  (--static shows every line, for checking the layout)"""
import sys
from xml.sax.saxutils import escape

STATIC = '--static' in sys.argv
W, LH, PAD, TOP = 900, 21, 22, 48
C = {'fg': '#d4d4d8', 'dim': '#8b8b94', 'user': '#93c5fd', 'red': '#f87171', 'amber': '#fbbf24',
     'green': '#4ade80', 'accent': '#c4b5fd', 'bg': '#16161d'}
# (text, colour, bold, delay in seconds)
L = [
    ('> Does vitamin D prevent respiratory infections? Cite sources.', 'user', True, 0.3),
    ('', 'fg', False, 0),
    ('● Vitamin D supplementation modestly reduces the risk of acute respiratory infection [1].', 'fg', False, 1.3),
    ('  High-dose vitamin D cures influenza outright in healthy adults [2].', 'fg', False, 1.8),
    ('  [1] Martineau AR et al. BMJ 2017. doi:10.1136/bmj.i6583', 'dim', False, 2.3),
    ('  [2] Hollander KP et al. N Engl J Med 2019. doi:10.1056/NEJMoa1999999', 'dim', False, 2.6),
    ('', 'fg', False, 0),
    ('⏺ Trust Gate · 2 claims · PubMed check + 3 independent reviewer runs', 'accent', True, 3.6),
    ('  83 [55–99]  moderate   Properly cited        "modestly reduces acute respiratory infection"', 'green', False, 4.6),
    ('  19 [ 1–51]  contested  Reference not found   "cures influenza outright in healthy adults"', 'red', False, 5.2),
    ('    ↳ stronger source: Zhu 2021, Front Nutr — meta-analysis of RCTs (PMID 35071300)', 'dim', False, 5.9),
    ('  ✗ overall 51/100 · low-value claim · sending back for revision 1 of 2', 'amber', True, 6.6),
    ('', 'fg', False, 0),
    ('● Vitamin D supplementation modestly reduces the risk of acute respiratory infection [1].', 'fg', False, 8.0),
    ('  There is no good evidence that vitamin D cures influenza [2].', 'fg', False, 8.5),
    ('  [2] Zhu Z et al. Front Nutr 2021. doi:10.3389/fnut.2021.799709', 'dim', False, 9.0),
    ('', 'fg', False, 0),
    ('⏺ Trust Gate · 2 claims · both sources verified on PubMed', 'accent', True, 10.0),
    ('  83 [55–99]  moderate   Properly cited', 'green', False, 10.6),
    ('  78 [47–98]  moderate   Cited and partly backed', 'green', False, 11.0),
    ('  ✓ overall 81/100 · passed · recorded in the hash-chain log', 'green', True, 11.6),
]
CYCLE = 17.0
H = TOP + LH * len(L) + PAD

css = [f"text{{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:13.5px;white-space:pre}}"]
rows = []
for i, (t, col, bold, d) in enumerate(L):
    if not t:
        continue
    y = TOP + LH * i
    style = ''
    if not STATIC:
        p = d / CYCLE * 100
        css.append(f'@keyframes k{i}{{0%,{p:.2f}%{{opacity:0}}{p + 1.5:.2f}%,96%{{opacity:1}}100%{{opacity:0}}}}'
                   f'.l{i}{{opacity:0;animation:k{i} {CYCLE}s linear infinite}}')
        style = f' class="l{i}"'
    w = ' font-weight="700"' if bold else ''
    rows.append(f'<text x="{PAD}" y="{y}" fill="{C[col]}"{w}{style}>{escape(t)}</text>')

svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" role="img" aria-label="Trust Gate catches a fake citation, sends the answer back, and passes the revised answer">
<style>{''.join(css)}</style>
<rect width="{W}" height="{H}" rx="10" fill="{C['bg']}"/>
<circle cx="22" cy="20" r="6" fill="#ff5f57"/><circle cx="42" cy="20" r="6" fill="#febc2e"/><circle cx="62" cy="20" r="6" fill="#28c840"/>
<text x="{W // 2}" y="24" fill="{C['dim']}" text-anchor="middle" style="font-size:12px">claude — trust-gate</text>
{chr(10).join(rows)}
</svg>
'''
out = sys.argv[sys.argv.index('--out') + 1] if '--out' in sys.argv else 'docs/demo.svg'
open(out, 'w').write(svg)
print('wrote', out)
