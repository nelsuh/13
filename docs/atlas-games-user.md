# Atlas: `games` database-д хэрэглэгч үүсгэх заавар

**Хэнд:** MongoDB Atlas-ийн "Mongol GPT" project дээр **Project Owner** эрхтэй хүнд.
**Зорилго:** 13 тоглоомын сервер mongolai cluster-ийн `games` database-д л хандах тусдаа хэрэглэгчтэй болох. Бусад database-д хандах эрх огт хэрэггүй.
**Хугацаа:** 5 орчим минут.

---

## Одоогийн байдал

- **Organization / Project:** MongolGPT / Mongol GPT
- **Cluster:** `mongolai` (M40, AWS Singapore)
- **Database:** `games`. Аль хэдийн үүсгэсэн, дотор нь `tournament_champions` collection байгаа.
- Одоо байгаа хэрэглэгчид (`gpt-backup`, `gpt-collector`, `gpt-history-2`, `mongolai`) аль нь ч `games`-д эрхгүй.

## Алхмууд

1. https://cloud.mongodb.com → **Mongol GPT** project-ийг нээнэ.
2. Зүүн цэс → **Security → Database & Network Access → Database Users**.
3. **+ ADD NEW DATABASE USER** дарна.
4. **Authentication Method:** `Password`.
5. **Username:** `games`
6. **Password:** **Autogenerate Secure Password**-ийг дарж үүсгээд **Copy** хийнэ. Нууц үгийг найдвартай газар хадгална (доорх «Нууц үгийг дамжуулах» хэсгийг үзнэ үү).
7. **Database User Privileges:**
   - **Built-in Role**-ийг **сонгохгүй** (Atlas admin, Read and write to any database гэх мэт бүх database-д эрх өгөх role-ыг сонгож болохгүй).
   - **Specific Privileges → Add Specific Privilege**:
     - Role: `readWrite`
     - Database: `games`
     - Collection: **хоосон** үлдээнэ (`games` database-ийн бүх collection).
8. **Restrict Access to Specific Clusters/Federated Database Instances**-ийг асаагаад зөвхөн **`mongolai`**-г сонгоно.
9. **Temporary User**-ийг асаахгүй.
10. **Add User** дарна. Хэрэглэгч бэлэн болоход 1–2 минут болно.

### Шалгах

Database Users жагсаалтад дараах мөр гарч ирсэн байх ёстой:

| User | MongoDB Roles | Resources |
|---|---|---|
| `games` | `readWrite@games` | `mongolai` |

`Resources` баганад **All Resources** биш, **mongolai** гэж бичигдсэн байх ёстой.

## Нууц үгийг дамжуулах

Холболтын string нь дараах хэлбэртэй:

```
mongodb+srv://games:<НУУЦ_ҮГ>@mongolai.3ht76ab.mongodb.net/?appName=games
```

- Нууц үгийг **Slack, Messenger, имэйл, чат зэрэгт бичихгүй**. Тэнд үүрд үлдэнэ.
- Хамгийн аюулгүй нь **серверийн эрхтэй хүн** доорх командыг өөрийн PowerShell дээр ажиллуулж, string-ийг сервер рүү шууд бичих. Команд string-ийг асуухад нь буулгаж (paste) оруулна:

```powershell
$u = Read-Host "mongolai URI"; "NEW_MONGODB_URI=$u`nNEW_MONGODB_DB=games" | ssh usion-games "sudo tee /opt/usion-games/env/13.games.env > /dev/null"
```

  Энэ нь string-ийг `usion-games` сервер дээрх зөвхөн root унших эрхтэй файлд бичнэ.
- Хэрэв нууц үгэнд `@ : / ? # %` тэмдэгт орсон бол URL-д тохируулан кодлох шаардлагатай. Autogenerate хийсэн нууц үг ихэвчлэн зөвхөн үсэг, тооноос бүрддэг тул асуудалгүй.

## Дараа нь (Claude хийнэ)

String сервер дээр бичигдсэний дараа дараах алхмуудыг хийнэ:

1. `games` хэрэглэгч `games` database-д уншиж, бичиж чадаж байгааг шалгана.
2. 13-ын 5 collection-ийг (`reminder_prefs`, `reminder_events`, `tournament_authority_draws`, `tournament_tables`, `tournament_champions`) `gpt-data-collector`-оос `games` руу хуулж, бичлэгийн тоог тулгана.
3. 13-ын серверийг `games` руу шилжүүлнэ. Сервер 30 орчим секунд зогсоно. Тэмцээн эхлэх 19:00 UB-ийн ойролцоо хийхгүй.
4. `gpt-data-collector` дахь хуучин хуулбарыг устгахгүй. Устгах эсэхийг дараа нь шийднэ.

## Асуудал гарвал

- **"ADD NEW DATABASE USER" товч идэвхгүй байвал:** таны бүртгэлд Project Owner эрх алга гэсэн үг. Organization-ийн owner-оос эрх авна.
- **`games` database харагдахгүй байвал:** Data Explorer → mongolai cluster-ийг refresh хийнэ. Database-ийг 2026-12-07-нд үүсгэсэн.
