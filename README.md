# All Booked – setup (no coding needed)

1. **Supabase (free):** create a project at supabase.com. In *SQL Editor*, paste and run `supabase/schema.sql`.
2. **Invite-only:** Authentication > Sign In / Providers > Email: turn **off** "Allow new users to sign up". Add each member under Authentication > Users > *Add user* (email + password, tick auto-confirm).
3. **Make yourself moderator:** Table Editor > `profiles` > tick `is_mod` on your row.
4. **Keys:** Project Settings > API. Copy the Project URL and `anon public` key into `js/config.js`.
5. **Add a book:** Storage > `books` bucket > upload `mybook.epub` and `mybook.jpg` (cover). Then Table Editor > `books` > Insert row: title, author, `epub_path` = `mybook.epub`, `cover_path` = `mybook.jpg`, dates, `status` = `current`. When finished, set it to `past` and add the next one (timeline = edit the dates anytime).
6. **Host free:** drag this folder onto netlify.com/drop (or use GitHub Pages / Cloudflare Pages). Members open the link and choose *Add to Home Screen* / *Install*.

Note: the "books" bucket is public so covers load; EPUBs are opened via private signed links.
