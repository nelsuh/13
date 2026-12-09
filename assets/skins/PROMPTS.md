# 13 — Хөзрийн skin prompt-ууд

Хөзрийг код зурдаг (`style.css` → `.card`). Хэмжээ нь **5:7**, тоо болон дүрсийг текстээр бичдэг.

## Дүрэм

1. **Тоо, дүрс (♠♥♦♣), үсэг битгий зур.** Тэдгээрийг код зурна.
2. Skin бүрт 2 зураг гаргана: **back** (ар тал) ба **face** (нүүрний дэвсгэр). Тус бүрийг тусад нь гарга.
3. **Ар тал хамгийн чухал.** Ширээн дээрх бусад хүмүүс таны хөзрийн арыг л хардаг.
4. **Нүүрний төв хэсэг цэвэр байна.** Хээг зөвхөн захад, нимгэн гаргана.
5. **Soyombo хэрэглэхгүй** (үндэсний бэлэг тэмдэг; daaluu дээр гаргасан шийдвэр).
6. Хадгалах газар: `13/assets/skins/<нэр>/back.png`, `face.png`

## Нийтлэг эхлэл (prompt бүрийн өмнө тавина)

```
Game asset, single playing card, perfectly straight-on orthographic front view, no perspective, no shadow, portrait aspect ratio exactly 5:7 (1000x1400), card fills the whole canvas edge to edge, rounded corners about 8% of the width, flat transparent background outside the corners. NO text, NO letters, NO numbers, NO card suits, NO watermark. Premium mobile game cosmetic, crisp clean shapes that stay readable at 60 pixels wide.
```

---

## 1. Шөнийн тал (Night Steppe) — санал болгож буй

**Back**
```
Back of a playing card in a "Night Steppe" style: deep midnight indigo to dark teal vertical gradient, a soft glowing Milky Way band sweeping diagonally across, tiny scattered stars, at the bottom a low silhouette of rolling steppe hills with two small white gers and a thin wisp of smoke, a crescent moon near the top. Thin bright silver line border inset from the edge with small silver star accents in the four corners. Flat modern vector illustration, smooth gradients, limited palette of indigo, teal, silver and a touch of warm moonlight, calm and elegant, perfectly symmetrical framing.
```

**Face**
```
Face background of a playing card, warm off-white matte paper with a very faint fine paper grain, completely plain and empty center, only a very thin indigo line border inset from the edge and a tiny silver star motif in each corner, minimal and clean, lots of empty space because the rank and suit will be drawn on top by code.
```

Дүрсний өнгө: улаан → **шүрэн улаан `#d94f5c`**, хар → **гүн хөх `#1f2a5a`**

---

## 2. Эсгий (Felt Craft)

**Back**
```
Back of a playing card made of soft handmade Mongolian felt, warm terracotta red field with visible fuzzy wool texture, a cream-colored stitched geometric nomadic pattern (simple interlocking hooks and diamonds) framing a centered cream felt medallion of a stylized running horse, visible hand stitching along a thin border, cozy, tactile, warm handcrafted feel, symmetrical.
```

**Face**
```
Face background of a playing card, soft cream undyed felt with a very subtle wool texture, completely plain and empty center, a thin terracotta stitched line border inset from the edge, tiny stitched diamond in each corner, minimal and clean.
```

Дүрсний өнгө: улаан → **терракота `#c4502f`**, хар → **хар хүрэн `#3a2a22`**

---

## 3. Неон хот (Neon City)

**Back**
```
Back of a playing card in a synthwave neon style: near-black deep purple background, a glowing magenta and electric cyan neon line frame inset from the edge, a centered neon outline of a stylized ger under a glowing crescent moon, faint perspective grid lines fading at the bottom, soft neon glow and bloom, clean vector shapes, symmetrical, vibrant but not cluttered.
```

**Face**
```
Face background of a playing card, very dark charcoal with a faint subtle purple tint, completely plain and empty center, a thin glowing cyan neon line border inset from the edge with a soft glow, tiny magenta neon dot in each corner, minimal and clean.
```

Дүрсний өнгө: улаан → **неон ягаан `#ff4fa3`**, хар → **неон цэнхэр `#4fe3ff`** (харанхуй нүүрэн дээр)
