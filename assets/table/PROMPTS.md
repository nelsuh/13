# 13 — Ширээний зураг (prompts)

13-ын ширээ бол **бүтэн дэлгэцийн дэвсгэр** юм. Одоогийнх нь ногоон даавуу, голдоо бүдэг алтан дугуйтай. Зураг дэлгэцийг бүтэн бүрхэнэ (`background-size: cover`). Тиймээс өргөн утсан дээр дээр, доор талаас нь, нарийн утсан дээр хоёр хажуугаас нь тайрагдана.

## Дэлгэц дээр юу хаана сууна

- **Дээд ба хоёр хажуу:** өрсөлдөгчдийн зураг, нэр, ар талаараа дэлгэгдсэн хөзөр.
- **Төв (өндрийн ~40%):** тавьсан хөзөр болон «Таны ээлж» гэсэн бичиг.
- **Доод 30%:** таны гарт байгаа хөзөр болон «Өнжих / Тавих» товч.

## Дүрэм (бүх зурагт)

1. **Хэмжээ:** босоо **9:19.5**, жишээ нь 1080×2340 px.
2. **Захгүй:** ширээний ирмэг, мод, хүрээ байхгүй. Бүхэлдээ даавуун гадаргуу байна.
3. **Төв тайван:** өндрийн 40% орчимд нэг **том дугуй медальон** байж болно. Өргөний 85% хэмжээтэй, маш бүдэг, ижил өнгөөр товойлгосон байна. Түүнээс өөр хээ төвд байхгүй.
4. **Хээ зөвхөн захад:** дөрвөн буланд бүдэг булангийн хээ байж болно. Гэхдээ хажуу талаасаа 8%-иас илүү дотогш орохгүй, учир нь хажуугаас тайрагдана.
5. **Доод хэсэг бараан:** доод 30% нь аажмаар бараан болно. Тэгвэл хөзөр, товч тод харагдана.
6. **Юу ч тавихгүй:** хөзөр, чип, шоо, бичиг, лого, хүн, гар байхгүй.
7. **Soyombo хэрэглэхгүй** (үндэсний бэлэг тэмдэг).
8. Хадгалах газар: `13/assets/table/<нэр>.png`

## Нийтлэг эхлэл (prompt бүрийн өмнө тавина)

```
Mobile card game table background, seen perfectly top-down, flat, no perspective, no tilt. Portrait aspect ratio 9:19.5 (1080x2340). The whole image is the playing surface edge to edge: no table edge, no rail, no wood frame, no floor. One large very subtle circular medallion centred at 40% of the height, about 85% of the image width, tone-on-tone embossed, barely visible. The centre and the area inside the medallion are calm and evenly lit with a soft overhead glow; the bottom 30% fades gently darker; soft vignette toward the corners. Any ornament only in the four corners and never more than 8% in from the left and right edges. Nothing on the surface: no cards, no chips, no dice, no text, no logo, no people, no hands. Photorealistic material, soft studio light, high detail, rich but not busy.
```

---

## 1. Хаан ширээ — улаан хилэн, алтан шугам (`royal.png`)

```
Surface is deep crimson velvet with a soft directional sheen. The centre medallion is a thin embossed gold ring with a faint inner ring, like a classic casino table marking. The four corners carry small faded gold Mongolian cloud-scroll filigree (no swastika motif). Warm, regal, evening light.
```

## 2. Шөнийн тал — хар хөх эсгий (`night.png`)

```
Surface is dark midnight-indigo felt with a fine wool texture and a few extremely faint tiny silver star specks scattered near the top only. The centre medallion is a thin silver ring. A very soft cool moonlight glow in the middle. Calm, mysterious, matches a night-steppe card deck.
```

## 3. Гэрийн тааз — терракота эсгий (`ger.png`)

```
Surface is warm terracotta handmade felt with visible soft wool fibres. The centre medallion is an embossed ring of simple cream-coloured stitched hooks, very low contrast. Corners carry small cream felt stitched nomadic corner motifs. Cosy, warm, handcrafted.
```

## 4. Хаш чулуу — ногоон гантиг (`jade.png`)

```
Surface is polished dark green jade-marble with soft natural cloudy veins, smooth and glossy but not reflective of any objects. The centre medallion is a thin inlaid gold ring. Deep, cool and luxurious, very calm in the middle.
```

## 5. Неон клуб — хар ягаан (`neon.png`)

```
Surface is near-black deep purple matte felt. The centre medallion is a thin softly glowing cyan neon ring with a faint magenta outer glow, the only light source, gently lighting the felt around it. Very dark corners. Modern night-club mood, clean and minimal.
```

## 6. Мөнгөн цас — цайвар саарал хилэн (`frost.png`)

```
Surface is cool pale silver-grey velvet with a soft frosty sheen. The centre medallion is a thin embossed silver ring with tiny snowflake-like dots along it, extremely faint. The bottom 30% fades to deep slate grey so light cards stay readable. Clean, winter, elegant.
```

---

## Гаргасны дараа

Зургуудаа `13/assets/table/` хавтас руу хийнэ. Би тэднийг webp болгон шахаж, бүтэн дэлгэцийн дэвсгэр болгон кодонд холбоно. Дараа нь 390×844 ба 375×667 хэмжээтэй утсан дээр тоглолтын дундаас зураг авч харуулна.

Анхаар: 5 дугаар (неон) болон 6 дугаар (цайвар) ширээн дээр одоогийн алтан өнгөтэй товч, бичиг тод харагдах эсэхийг харах хэрэгтэй. Шаардлагатай бол тэдгээрийн өнгийг ширээ тус бүрт тааруулна.
