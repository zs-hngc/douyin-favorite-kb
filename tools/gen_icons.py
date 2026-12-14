"""生成扩展图标（纯标准库，无第三方依赖）。
运行：python tools/gen_icons.py
输出：icons/icon16.png / icon48.png / icon128.png
图形：粉玫瑰渐变圆角底 + 白色书签，4x 超采样抗锯齿。
"""
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'icons')
os.makedirs(OUT, exist_ok=True)


def clamp(v):
    return max(0, min(255, int(v)))


def in_round_rect(x, y, w, h, r):
    cx = min(max(x, r), w - r)
    cy = min(max(y, r), h - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def in_bookmark(x, y, w, h):
    left, right = w * 0.35, w * 0.65
    top, bottom = h * 0.25, h * 0.77
    if not (left <= x <= right and top <= y <= bottom):
        return False
    vtop = h * 0.63
    if y > vtop and abs(x - w / 2) < (y - vtop) * 0.9:
        return False
    return True


def render(size):
    ss = 4
    rows = []
    for py in range(size):
        row = bytearray()
        for px in range(size):
            sr = sg = sb = sa = 0
            for sy in range(ss):
                for sx in range(ss):
                    x = px + (sx + 0.5) / ss
                    y = py + (sy + 0.5) / ss
                    if not in_round_rect(x, y, size, size, size * 0.22):
                        continue
                    t = x / size * 0.4 + y / size * 0.6
                    r0, g0, b0 = clamp(235 - 95 * t), clamp(95 - 43 * t), clamp(140 - 50 * t)
                    if in_bookmark(x, y, size, size):
                        rr, gg, bb = 255, 245, 250
                    else:
                        rr, gg, bb = r0, g0, b0
                    sr += rr
                    sg += gg
                    sb += bb
                    sa += 255
            if sa:
                n = sa // 255
                row += bytes((clamp(sr / n), clamp(sg / n), clamp(sb / n), clamp(round(sa / (ss * ss)))))
            else:
                row += bytes((0, 0, 0, 0))
        rows.append(bytes(row))
    return rows


def chunk(tag, data):
    return (struct.pack('>I', len(data)) + tag + data +
            struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff))


def write_png(path, rows, size):
    raw = b''.join(b'\x00' + r for r in rows)
    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    blob = (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) +
            chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))
    with open(path, 'wb') as f:
        f.write(blob)


for s in (16, 48, 128):
    target = os.path.join(OUT, 'icon%d.png' % s)
    write_png(target, render(s), s)
    print('written:', target)
