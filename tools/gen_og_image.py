#!/usr/bin/env python3
"""Builds site/assets/og-image.png, the 1200x630 preview card that link
previews (Open Graph / Twitter) show for the website. Needs Pillow.
Run from the repo root: python3 tools/gen_og_image.py"""
from PIL import Image, ImageDraw, ImageFont

W, H = 1200, 630
BG, FG, MUTED, ACCENT = (20, 21, 23), (236, 236, 232), (160, 163, 168), (79, 184, 148)
BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
REG = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"

img = Image.new("RGB", (W, H), BG)
d = ImageDraw.Draw(img)
d.rectangle([0, 0, W, 10], fill=ACCENT)

# a T-Deck screenshot, scaled up without smoothing (it's pixel art)
shot = Image.open("guides/images/tdeck-dm-reply.png").convert("RGB")
shot = shot.resize((shot.width * 7 // 5, shot.height * 7 // 5), Image.NEAREST)
sx, sy = W - shot.width - 70, (H - shot.height) // 2 + 10
d.rounded_rectangle([sx - 14, sy - 14, sx + shot.width + 14, sy + shot.height + 14], 18, fill=(44, 46, 50))
img.paste(shot, (sx, sy))

x = 70
title = ImageFont.truetype(BOLD, 64)
d.text((x, 150), "Mesh", font=title, fill=FG)
d.text((x + d.textlength("Mesh", font=title), 150), "Core", font=title, fill=ACCENT)
d.text((x, 225), "Extras", font=title, fill=FG)
body = ImageFont.truetype(REG, 25)
for i, line in enumerate(["Browser chat for any companion radio",
                          "Web flasher and setup over USB",
                          "K.I.S.S. Messenger and Personal Relay"]):
    y = 345 + i * 44
    d.ellipse([x, y + 10, x + 12, y + 22], fill=ACCENT)
    d.text((x + 28, y), line, font=body, fill=MUTED)
d.text((x, 540), "thatsfguy.github.io/meshcore-extras", font=ImageFont.truetype(REG, 24), fill=ACCENT)

img.save("site/assets/og-image.png", optimize=True)
print("wrote site/assets/og-image.png")
