# SPDX-License-Identifier: GPL-3.0-or-later
"""Side-by-side comparison sheets for the visual pick (KAN-184).

python sheet.py --out DIR --cell 800 A=renders/x B=renders/y ...

For every view and shading mode, writes compare_<mode>_<view>.png with the candidates side by side
under their blind labels. Only the labels the caller passes appear: never a candidate's origin.
"""
import argparse
import concurrent.futures
import json
import os
import re
import threading

from PIL import Image, ImageDraw, ImageFont

LABEL = re.compile(r'^[A-Z]$')


def font(size):
    for path in ('/System/Library/Fonts/Helvetica.ttc', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--cell', type=int, default=800)
    parser.add_argument('candidates', nargs='+', metavar='LABEL=DIR')
    args = parser.parse_args()
    columns = []
    for item in args.candidates:
        label, _, folder = item.partition('=')
        if not LABEL.match(label) or not os.path.isdir(folder):
            raise SystemExit('candidates are A=DIR with one capital letter')
        columns.append((label, folder))
    # The candidate folders hold pictures only (render.json would name the source mesh).
    images = sorted(name for name in os.listdir(columns[0][1]) if name.endswith('.png'))
    if not images:
        raise SystemExit('no renders in ' + columns[0][1])
    os.makedirs(args.out, exist_ok=True)
    cell, header = args.cell, args.cell // 10
    font_size = max(18, cell // 14)
    tls = threading.local()

    def build_sheet(image):
        title = getattr(tls, 'title', None)
        if title is None:
            title = font(font_size)
            tls.title = title
        sheet = Image.new('RGB', (cell * len(columns), header + cell), 'white')
        draw = ImageDraw.Draw(sheet)
        for index, (label, folder) in enumerate(columns):
            draw.text((index * cell + 12, 8), label, fill='black', font=title)
            path = os.path.join(folder, image)
            if os.path.exists(path):
                with Image.open(path) as render:
                    rgb = render.convert('RGB')
                    if rgb.size != (cell, cell):
                        rgb = rgb.resize((cell, cell), Image.LANCZOS)
                    sheet.paste(rgb, (index * cell, header))
            draw.rectangle([index * cell, header, (index + 1) * cell - 1, header + cell - 1], outline=(170, 170, 170))
        name = 'compare_' + image
        sheet.save(os.path.join(args.out, name))
        return name

    workers = min(len(images), os.cpu_count() or 4)
    if workers > 1:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            written = list(pool.map(build_sheet, images))
    else:
        written = [build_sheet(image) for image in images]
    print(json.dumps(written))


main()
