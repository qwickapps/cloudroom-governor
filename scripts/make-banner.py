"""Draws assets/banner.png (1280x640), the store banner for Optimus.

Run: python3 scripts/make-banner.py   (needs Pillow and the Inter font)
"""
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

S = 2  # draw at 2x, then scale down for smooth edges
W, H = 1280 * S, 640 * S
FONTS = Path('/usr/share/fonts/opentype/inter')


def font(name, size):
    return ImageFont.truetype(str(FONTS / f'Inter-{name}.otf'), size * S)


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def hexc(h):
    h = h.lstrip('#')
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


img = Image.new('RGB', (W, H))
px = img.load()
c1, c2 = hexc('#2f54c7'), hexc('#5a33c4')
for y in range(H):
    for x in range(0, W, 4):
        t = (x / W) * 0.65 + (y / H) * 0.35
        col = lerp(c1, c2, t)
        for k in range(4):
            if x + k < W:
                px[x + k, y] = col

d = ImageDraw.Draw(img, 'RGBA')
# soft light circles
glow = Image.new('RGBA', (W, H), (0, 0, 0, 0))
g = ImageDraw.Draw(glow)
g.ellipse((W * 0.55, -H * 0.4, W * 1.2, H * 0.7), fill=(255, 255, 255, 28))
g.ellipse((-W * 0.2, H * 0.6, W * 0.35, H * 1.5), fill=(255, 255, 255, 18))
glow = glow.filter(ImageFilter.GaussianBlur(60 * S))
img.paste(glow, (0, 0), glow)
d = ImageDraw.Draw(img, 'RGBA')


def gauge(cx, cy, r, w, color=(255, 255, 255)):
    box = (cx - r, cy - r, cx + r, cy + r)
    d.arc(box, 180, 360, fill=color + (90,), width=w)
    d.arc(box, 180, 290, fill=color + (255,), width=w)
    d.line((cx, cy, cx + r * 0.52, cy - r * 0.66), fill=color + (255,), width=round(w * 0.9))
    d.ellipse((cx - w, cy - w, cx + w, cy + w), fill=color + (255,))


# logo tile
X0, Y0, T = 96 * S, 118 * S, 120 * S
d.rounded_rectangle((X0, Y0, X0 + T, Y0 + T), radius=28 * S, fill=(255, 255, 255, 40), outline=(255, 255, 255, 90), width=2 * S)
gauge(X0 + T // 2, Y0 + T * 0.66, round(T * 0.32), round(8 * S))

white = (255, 255, 255, 255)
soft = (233, 236, 255, 235)
d.text((X0, Y0 + T + 34 * S), 'Optimus', font=font('Bold', 88), fill=white)
lines = ['Keep every agent busy without', 'hitting your usage limits.']
y = Y0 + T + 150 * S
for ln in lines:
    d.text((X0, y), ln, font=font('Medium', 32), fill=soft)
    y += 44 * S
d.text((X0, y + 26 * S), 'Usage governor for Cloudroom  ·  by QwickApps', font=font('Regular', 22), fill=(220, 225, 255, 200))

# mock dashboard card
CX, CY, CW, CH = 700 * S, 150 * S, 480 * S, 340 * S
shadow = Image.new('RGBA', (W, H), (0, 0, 0, 0))
ImageDraw.Draw(shadow).rounded_rectangle((CX, CY + 18 * S, CX + CW, CY + CH + 18 * S), radius=24 * S, fill=(20, 10, 60, 90))
shadow = shadow.filter(ImageFilter.GaussianBlur(24 * S))
img.paste(shadow, (0, 0), shadow)
d = ImageDraw.Draw(img, 'RGBA')
d.rounded_rectangle((CX, CY, CX + CW, CY + CH), radius=24 * S, fill=(255, 255, 255, 250))
ink, ink2, track = (24, 24, 27, 255), (91, 91, 99, 255), (236, 236, 232, 255)
d.text((CX + 32 * S, CY + 28 * S), 'Accounts', font=font('SemiBold', 22), fill=ink)
d.rounded_rectangle((CX + CW - 120 * S, CY + 26 * S, CX + CW - 32 * S, CY + 54 * S), radius=14 * S, fill=(230, 242, 235, 255))
d.ellipse((CX + CW - 108 * S, CY + 36 * S, CX + CW - 100 * S, CY + 44 * S), fill=(31, 138, 85, 255))
d.text((CX + CW - 94 * S, CY + 30 * S), 'Live', font=font('Medium', 16), fill=(31, 107, 69, 255))
rows = [
    ('Claude Max', 'On pace · 62%', 0.62, (47, 84, 199, 255)),
    ('ChatGPT Pro', 'On pace · 48%', 0.48, (47, 84, 199, 255)),
    ('Gemini', 'Slow down · 81%', 0.81, (163, 70, 10, 255)),
    ('Local Qwen', 'Free · no limit', 0.22, (31, 138, 85, 255)),
]
ry = CY + 84 * S
for name, note, v, col in rows:
    d.text((CX + 32 * S, ry), name, font=font('Medium', 18), fill=ink)
    nf = font('Regular', 16)
    tw = d.textlength(note, font=nf)
    d.text((CX + CW - 32 * S - tw, ry + 2 * S), note, font=nf, fill=ink2)
    by = ry + 32 * S
    d.rounded_rectangle((CX + 32 * S, by, CX + CW - 32 * S, by + 10 * S), radius=5 * S, fill=track)
    d.rounded_rectangle((CX + 32 * S, by, CX + 32 * S + (CW - 64 * S) * v, by + 10 * S), radius=5 * S, fill=col)
    ry += 62 * S

out = img.resize((1280, 640), Image.LANCZOS)
dest = Path(sys.argv[1] if len(sys.argv) > 1 else 'assets/banner.png')
out.save(dest, optimize=True)
print(dest, dest.stat().st_size)
