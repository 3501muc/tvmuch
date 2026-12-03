# Laporan audit footprint

Rancangan: [audit-footprint-orderflow.md](audit-footprint-orderflow.md). Laporan ini diisi per langkah.

## A1 — Footprint vs kline Binance (2026-12-02)

Skrip: `app/scripts/audit/klines.js` (tidak memakai kode app; membaca `/api/footprint` dan kline REST Binance).
Per bar dicek tiga hal:
- Σ(buy+sell) = volume kline
- Σbuy = taker buy base volume kline
- baris terendah dan tertinggi memuat low dan high kline (dihitung dengan integer)

Toleransi: 1e-8 × volume.

```
node scripts/audit/klines.js BTCUSDT 1m --from 2026-11-29 --to 2026-12-02
```

### Hari dari arsip (2026-11-29 .. 2026-12-01, 3 hari penuh)

| Simbol | 1m | 5m | 15m | 1h | 4h | 1d | Error relatif maks |
|--------|----|----|-----|----|----|----|--------------------|
| BTCUSDT | 4320/4320 | 864/864 | 288/288 | 72/72 | 18/18 | 3/3 | 6,5e-16 |
| ETHUSDT | 4320/4320 | 864/864 | 288/288 | 72/72 | 18/18 | 3/3 | 8,9e-16 |
| BTCUSDT.P | 85,1% | 80,7% | 74,3% | 72,2% | 77,8% | 3/3 | 9,7e-2 (1m), 9,2e-4 (1h) |
| SOLUSDT.P | 94,4% | 94,9% | 95,1% | 72/72 | 18/18 | 3/3 | 3,8e-2 (1m) |

**Spot: lulus 100% di semua TF.** Volume, sisi taker, dan baris high/low cocok persis dengan Binance (selisih
hanya pembulatan float, ~1e-16). Rantai perhitungannya benar dari arsip sampai API: klasifikasi sisi (`m` = taker
jual), bucket waktu, level harga (`floor(price/step)`), encode/decode, dan pembulatan ke client.

**Perp: volume total benar, tetapi sebagian kecil volume masuk ke bar sebelah.**
- Kegagalan datang berpasangan di bar yang bersebelahan, dengan error sama besar dan berlawanan tanda. Di BTCUSDT.P 1m,
  641 dari 644 kegagalan punya tetangga yang juga gagal. Di SOLUSDT.P: 240 dari 241.
- Jumlah error semua bar yang gagal hampir nol: 9,9e-13 (BTCUSDT.P) dan 1,3e-11 (SOLUSDT.P). Volume tidak hilang,
  hanya pindah bar. Bar 1d lulus 100%.
- Penyebab (diuji langsung ke REST Binance pada 12:54 UTC): aggTrade futures bisa menggabungkan beberapa trade dengan
  waktu berbeda (31 dari 354 agregat), dan `T` selalu = waktu trade **pertama**. Kline memakai waktu tiap trade.
  Kalau satu agregat melewati batas menit, sisa trade-nya kita masukkan ke menit sebelumnya. Di spot, 0 dari 191
  agregat punya waktu berbeda, karena itu spot lulus 100%.
- Ini batas sumber data `aggTrade`, bukan bug kode. Besarnya biasanya 0,001–0,1 BTC per pasangan menit. Kasus
  terburuk: 9,7% volume satu bar 1m, atau 0,09% volume satu bar 1h.

### Data live hari ini (2026-12-02 01:56 .. 12:55 UTC)

Server dinyalakan 12:49 UTC setelah mati sejak 02:26. Saat start, server mengisi lubang lewat REST (repair).

| Simbol | Lulus | Hilang | Selisih | Penjelasan |
|--------|-------|--------|---------|------------|
| BTCUSDT 1m | 560 | 96 | 3 | Repair berhenti di batas 300k trade (11:12). 11:13–12:48 kosong. 3 menit tepi (01:56, 11:12, 12:49) terisi sebagian. |
| BTCUSDT.P 1m | 326 | 287 | 46 | Repair berhenti 08:01, sehingga 08:02–12:48 kosong. Sisanya pasangan batas perp dan menit tepi. |
| SOLUSDT.P 1m | 638 | 0 | 21 | Repair selesai penuh. Selisih = pasangan batas perp, ditambah 01:56. |
| ETHUSDT 1m | 5 | 653 | 1 | Tidak ada repair sama sekali: saat start belum ada titik lanjut, karena arsip 12-01 baru diimpor sesudah start. 12:50–12:54 lulus. |

**Menit yang direkam live dan menit hasil repair lulus 100% di spot.** Semua kegagalan terjelaskan oleh dua hal:
- Lubang rekaman (T5, terbukti): setelah server mati beberapa jam, BTC melebihi batas repair 300k trade. Jam-jam itu
  kosong sampai arsip hari ini terbit besok pagi (UTC) dan diimpor otomatis. Chart tidak memberi tanda apa pun.
- Efek batas perp di atas.

### Temuan baru

- **T7 terjawab:** perp tidak kehilangan volume. Bar berukuran menit bisa bergeser sedikit karena `T` aggTrade futures
  = waktu trade pertama.
- **T8:** simbol yang belum punya data live tidak di-repair saat start. Arsip diimpor sesudah titik lanjut dibaca,
  jadi hari berjalan kosong sampai arsip besok. Contoh: ETHUSDT 00:00–12:48.
- **T5 terbukti dengan angka:** BTCUSDT kosong 96 menit, BTCUSDT.P 287 menit, ETHUSDT 12 jam. Semuanya sementara, sampai
  arsip besok.

### Belum dicakup A1

- `fp_minutes` (data per tick untuk Imbalance) tidak dicek di sini. A1 memeriksa `fp_bars` (data chart). Lihat B3.
- Belum ada kegagalan `extra` (bar footprint tanpa kline) yang diuji.

### Keputusan baru

- **K5.** Perp: terima pergeseran kecil (didokumentasikan), atau cari sumber trade mentah? Untuk riwayat tersedia arsip
  `trades` harian, ukurannya jauh lebih besar. Untuk live, belum dicek apakah Binance futures punya stream trade mentah
  publik.
- **K6.** Lubang rekaman: tandai bar yang belum lengkap di chart, naikkan batas repair, atau keduanya?

## A2 + B3 — Data footprint vs arsip Binance (2026-12-02)

Skrip: `app/scripts/audit/archive.js` (tidak memakai kode app untuk data; membaca DB langsung dengan decoder sendiri).
Arsip `aggTrades` harian dari data.binance.vision diunduh ke memori, SHA-256 dicek terhadap `.CHECKSUM`, lalu
dihitung ulang dengan integer (satuan 1e-8).

```
node scripts/audit/archive.js BTCUSDT 2026-12-01 --base http://127.0.0.1:3100
```

| Simbol, hari | Trade di arsip | `fp_minutes` | `fp_bars` (1m..1d) |
|--------------|----------------|--------------|--------------------|
| SOLUSDT.P 2026-11-30 | 260.083 | 1440/1440 identik | semua TF identik |
| BTCUSDT 2026-12-01 | 1.359.856 | 1440/1440 identik | semua TF identik |
| BTCUSDT.P 2026-12-01 | 2.158.658 | 1440/1440 identik | semua TF identik |

Yang dibandingkan per menit: daftar level, jumlah trade buy/sell, volume buy/sell (selisih ≤ 1e-9), id trade
pertama dan terakhir. Per TF: semua baris bar.

**Lulus 100%.** Impor arsip, klasifikasi sisi, bucket waktu, level per tick (`fp_minutes`), level per baris
(`fp_bars`) dan encode biner benar. **B3 lulus**: data per tick yang dipakai Imbalance sama persis dengan arsip.

Catatan: ini menguji hari yang diimpor dari arsip. Menit yang direkam live sudah diuji di A1 (lulus di spot).

## B1 — Aturan Imbalance vs DLL ATAS (IL)

Sumber: IL `Imbalance Levels.dll` v1.0.0.0 (dibaca dengan REA `inspect_managed_members`), dibandingkan dengan
`public/imbalance.js`.

| Aturan | DLL | App | Status |
|--------|-----|-----|--------|
| Level kosong | dilewati (info null) | hanya level yang ada trade | sama |
| Pasangan diagonal | buy: `ask[i+1]` vs `bid[i]`; sell: `bid[i]` vs `ask[i+1]` | sama | sama |
| Perbandingan | `aggr > other × ratio / 100` (ketat) | sama | sama (lihat B2 soal float) |
| Ratio saat sisi lawan 0 | = setting ratio | sama | sama |
| `Ignore zero` | lewati pasangan kalau ambang = 0 | sama | sama |
| Zona | ≥ `range` flag berturut-turut | sama | sama |
| Batas zona buy | `[start, last+1]` | sama | sama |
| Batas zona sell | `[start-1, last]` (geser satu level ke bawah) | sama | sama, termasuk keanehan DLL ini |
| Volume zona | Σ ask `[start+1..last+1]` (buy), Σ bid `[start..last]` (sell) | sama | sama |
| Ratio zona | `(int)max(ratio)` | `Math.trunc(maxR)` | sama (lihat B2 soal float) |
| Filter close | buy: tengah < close; sell: tengah > close | sama | sama |
| Filter volume | volume ≥ setting | sama | sama |
| Touch | buy: `Low <= Top`; sell: `High >= Bottom`, hanya zona dari bar sebelumnya, dicek sebelum zona baru | sama | sama |
| Bar berjalan | zona sementara dihitung ulang (RemoveAll) | dihitung ulang tiap update | sama |
| Ukuran level | selalu 1 tick | `ticks`, default AUTO = 1 baris footprint | **beda** (T2, K2) |

**Semua aturan cocok, kecuali ukuran level** (sudah tercatat sebagai T2). Keanehan zona sell (geser satu level ke
bawah) ada di DLL dan sengaja ikut di-port. Golden test yang ada (`test/imbalance.test.js`) sudah mencakup aturan
di atas, termasuk zona tidak tersentuh oleh bar-nya sendiri. Tidak ada test baru yang perlu ditambah untuk B1.

## B2 — `detect()` server vs referensi integer

Referensi: port DetectStacks dengan integer (`refDetect` di `archive.js`), dari data tick hasil arsip. Dibandingkan
dengan `/api/imbalance` per bar: sisi, bottom, top, volume (≤ 1e-9), ratio. Kombinasi: 6 TF × ticks {1, AUTO} × 2
setting (`500/3/0` dan `300/2/ignore0`). SOLUSDT.P: AUTO = 1 tick, jadi hanya ticks 1.

| Simbol | Zona referensi | Bar beda hanya ratio −1 | Bar beda di pasangan tepat ambang | Bar beda lain |
|--------|----------------|-------------------------|-----------------------------------|---------------|
| SOLUSDT.P | 2.484 | 36 | 0 | 0 |
| BTCUSDT | 250.664 | 1.419 | 27 | **0** |
| BTCUSDT.P | 171.493 | 2.704 | 262 | **0** |

**Logika `detect()` benar. Semua selisih berasal dari aritmetika float** (DLL memakai `decimal`):
- **Ratio satu lebih rendah.** `(aggr / other) × 100` di float bisa jadi 699,99999… lalu `Math.trunc` = 699.
  Contoh: other 0,00001, aggr 0,00007 memberi 699, seharusnya 700. Hanya label "7.0x" vs "6.9x" yang beda.
- **Pasangan tepat di ambang.** Kalau `aggr = ratio% × other` persis, DLL tidak memberi flag (`>` ketat). Di float,
  `other × ratio / 100` kadang sedikit di bawah nilai pasti, jadi app memberi flag. Contoh: other 0,00007,
  aggr 0,00035, ratio 500: ambang float = 0,00034999…, sehingga flag. Akibatnya app kadang menampilkan zona
  tambahan atau zona lebih panjang. Kasus ini sering di BTC karena kuantitas kecil berupa kelipatan bulat.

**Diperbaiki (2026-12-02).** `detect()` sekarang menghitung dengan integer satuan 1e-8:
`A = round(aggr × 1e8)`, `O = round(other × 1e8)`; flag kalau `A × 100 > O × ratio`; ratio = `floor(A × 100 / O)`.
Hasilnya pasti selama kuantitas level dan ratio% × sisi lawan di bawah ~9e5 koin (hasil kali di bawah 2^53). Di atas
itu ketelitiannya sama dengan float. Dua test baru di `test/imbalance.test.js` memakai contoh di atas.

Audit B2 diulang sesudah perbaikan: **0 bar beda** di ketiga simbol (ratio, pasangan tepat ambang, dan lainnya).
A2, B5 dan B6 tidak berubah.

## B5 — `levels()` vs referensi

Referensi: `refLevels` dengan semantik OnCalculate DLL (filter close, touch, urutan cek). Input: kline Binance hari
itu dan zona referensi.

| Simbol | Zona sesudah filter close |
|--------|---------------------------|
| SOLUSDT.P | 610, identik |
| BTCUSDT | 112.699, identik |
| BTCUSDT.P | 35.853, identik |

**Lulus 100%.** Bagian kedua B5 (bandingkan dengan `imbalance_levels.pine` di TradingView) belum dikerjakan: masih
menunggu K4 (akun Premium).

## B6 — Batas zona dengan AUTO (baris > 1 tick)

Pertanyaan T3: dengan AUTO, harga level = tepi bawah baris. Zona buy berakhir di tepi bawah baris `last+1`, bukan
tepi atasnya. Bagaimana kalau zona menutup baris penuh (`cover`)?

| Simbol | AUTO | Kandidat zona | Hasil filter close berubah | Bar touch berubah |
|--------|------|---------------|----------------------------|-------------------|
| SOLUSDT.P | 1 tick | 668 | 37 | 60 |
| BTCUSDT | 500 tick | 1.106 | 33 | 109 |
| BTCUSDT.P | 50 tick | 790 | 31 | 81 |

Sekitar 3–4% kandidat berubah lolos/tidaknya filter close, dan 8–10% berubah bar touch-nya. Ini bukan bug: aturan
DLL memakai harga level, dan DLL selalu 1 tick, jadi DLL tidak punya jawaban untuk baris lebih besar.
Keputusan K3 tetap milik pemakai:
- **tepi bawah** (sekarang): sama dengan DLL kalau ticks = 1;
- **baris penuh**: zona terlihat menutup baris footprint yang ditandai, touch sedikit lebih cepat.

Kalau K2 memilih ticks = 1 sebagai default, K3 tidak berlaku untuk default.

## Belum dikerjakan

- **B4 (cache).** Bar yang sudah di-cache sebagai final saat repair masih berjalan harus dihitung ulang setelah menit
  telat ditulis. Butuh skenario A4 (repair yang sengaja diganggu) di server uji. Ditunda bersama A3/A4.
- **B6 bagian T4.** Hitungan sel tebal di footprint yang tidak cocok dengan zona belum dibuat.

## Ringkasan A2 + B

- Data footprint (`fp_minutes`, `fp_bars`) identik dengan arsip Binance.
- Aturan Imbalance identik dengan DLL, termasuk keanehan zona sell.
- `detect()` sempat beda karena float. Sudah diperbaiki dengan integer; B2 sekarang 0 selisih.
- `levels()` identik dengan referensi.
- Belum: B4, B6 bagian T4, dan perbandingan Pine untuk B5 (K4).
- Ukuran level (T2/K2) dan batas zona AUTO (T3/K3) tetap keputusan desain.

## T5 + T8 — Perbaikan lubang rekaman (2026-12-02)

Perubahan (`src/footprint.js`, `src/db.js`, `src/binance.js`, test di `test/footprint.test.js`):
- **Tanpa batas 300k trade.** Lubang di urutan id aggTrade direpair penuh lewat REST, dari yang paling lama.
- **Tulis bertahap.** Selama repair, menit dan bar yang berakhir sebelum titik repair langsung ditulis, karena
  semua trade-nya sudah masuk. Memori tidak menumpuk sepanjang repair.
- **Jeda dibagi per market.** Semua simbol yang direpair bersamaan berbagi satu jeda: spot 4 request/detik
  (960 weight/menit), perp 1 request/detik (1.200 weight/menit). Batas IP Binance 6.000 dan 2.400. Sebelumnya jeda
  per simbol, jadi 8 simbol perp sekaligus bisa mencapai ~9.600 weight/menit, dan itu berisiko 429 lalu ban IP.
- **Retry.** Request yang gagal diulang tiap 30 detik, sampai 10 kali berturut-turut. Sesudah itu sisa lubang
  ditinggal untuk arsip, dan untuk start berikutnya.
- **Saat start (T8 dan lubang lama).** Menit hari ini (UTC) yang tersimpan dicek: harus mulai dari trade pertama
  hari itu dan id-nya bersambung tanpa celah (`dayComplete`). Kalau tidak, hari ini dibangun ulang dari REST mulai
  trade pertama, dan bucket hari ini yang sudah tersimpan ditimpa. Hari-hari sebelumnya tetap dari arsip.

Verifikasi di server uji (start 13:23 UTC), lalu A1 untuk hari ini 00:00–13:25 UTC:

| Simbol | Trade direpair | A1 1m sebelumnya (01:56–12:55) | A1 sesudah perbaikan |
|--------|----------------|--------------------------------|----------------------|
| BTCUSDT | 467.675 | 560 lulus, 96 hilang, 3 sebagian | 1m 805/805, 5m 161/161, 1h 13/13 |
| ETHUSDT | 329.697 | 5 lulus, 653 hilang | 1m 805/805 |
| SOLUSDT.P | 109.166 | 638 lulus, 21 selisih | 1m 783/805 dengan 0 hilang, 1h 13/13 |

- Rebuild ketiga simbol selesai dalam ~3 menit. Memori server uji 129 MB selama rebuild.
- 22 selisih SOLUSDT.P semuanya berpasangan (+x di satu menit, −x di menit berikutnya). Itu efek batas perp (T7),
  bukan lubang.
- Selama rebuild, jumlah menit tersimpan naik terus (BTCUSDT 584 → 627 → 805). Tulis bertahap berjalan.
- Jeda bersama diuji dengan LINKUSDT.P dan ADAUSDT.P yang dibangun ulang bersamaan: 79 request dalam ~79 detik,
  tanpa 429. A1 hari ini: 0 menit hilang, 1h 13/13. Selisih di 1m adalah efek batas perp.
- Start ulang sesudahnya tidak memicu rebuild: hari ini dinilai lengkap, termasuk perp. Hanya ekor sejak stop yang
  direpair (843 / 311 / 166 trade), dan menit di sekitar restart lulus A1.

Yang tersisa:
- Lubang masih bisa terjadi dalam dua kasus. Pertama, repair gagal 10 kali berturut-turut. Kedua, ada sisa hari
  kemarin sesudah stop melewati tengah malam UTC; sisa itu menunggu arsip (beberapa jam). Kasus pertama diperbaiki
  sendiri saat start berikutnya. Keduanya sekarang ditandai di chart (bagian berikut).
- Start pertama server utama sesudah perubahan ini membangun ulang hari ini untuk hampir semua 16 simbol, karena
  kebanyakan baru punya 15 menit. Jeda bersama membuat perp total 1 request/detik. BTCUSDT.P saja menjelang akhir
  hari ~35 menit, semua perp bisa lebih dari 1 jam. Selama itu footprint hari ini terisi bertahap.
- Jalur retry belum diuji dengan kegagalan sungguhan.

## K6 — Penanda lubang di chart (2026-12-03)

- **Server:** `GET /api/footprint/gaps?symbol=&from=&to=` mengembalikan rentang waktu yang kehilangan trade:
  - lompatan id aggTrade antara dua menit tersimpan (`minuteGaps`, sampai arsip harian mengganti harinya);
  - lubang yang sedang direpair, dari titik repair sampai trade yang menemukan lubang itu.
- **Chart:** bar yang kena lubang diarsir amber tipis, dengan label `DATA BELUM LENGKAP` di awal tiap rentang.
  Penanda tampil di mode footprint dan saat Imbalance Levels aktif, diperbarui tiap 60 detik. Garis `FOOTPRINT ▸`
  tidak lagi muncul sesudah lubang, karena di situ data berlanjut, bukan mulai.
- **Uji** (server uji dengan database terpisah `fp_test`, lalu dihapus):
  - rebuild hari ini (848.929 trade): area yang belum direpair diarsir dan mengecil sampai hilang (`gaps: []`);
  - 30 menit dihapus dari `fp_minutes`: API memberi 09:59–10:31 UTC, dan 4 bar 15m diarsir;
  - mode candle tanpa Imbalance tidak menampilkan penanda, dengan Imbalance menampilkannya;
  - 2 test baru (`minuteGaps`), `npm test` 32/32.

### T9 — stream WebSocket tanpa deteksi koneksi mati (diperbaiki 2026-12-03)

Server utama (start 20:42 WIB) berhenti merekam footprint sejak 13:55 UTC untuk semua simbol, dan tidak pulih.
Postgres tidak menulis apa pun antara 20:53 dan 03:33 WIB, jadi kemungkinan laptop sleep. `src/binance.js` hanya
reconnect saat event `close`. Koneksi TCP yang putus diam-diam (sleep, ganti jaringan) tidak pernah memicu `close`,
sehingga tidak ada trade baru, tidak ada lubang yang terdeteksi, tidak ada repair, dan penanda pun tidak muncul.

**Perbaikan** (`src/binance.js`): tiap koneksi mencatat kapan terakhir ada `open`, pesan, atau ping dari Binance.
Tiap 10 detik, koneksi yang terbuka, punya stream, dan diam ≥ 60 detik diputus (`ws.terminate()`), dengan log
`stream silent for N s, reconnecting`. Handler `close` yang sudah ada lalu reconnect; `onOpen` mengisi celah kline, dan
lompatan id trade memicu deteksi lubang dan repair seperti biasa. Stream yang hanya sepi cukup membayar satu reconnect.

**Uji:**
- `test/binance.test.js`: server WebSocket lokal yang menerima koneksi lalu diam tanpa menutupnya (seperti TCP
  setengah terbuka sesudah sleep). Dengan timer palsu, 70 detik kemudian klien memutus dan membuka koneksi baru.
  `npm test` 33/33.
- Stream Binance sungguhan, simbol sepi (LINKUSDT dan ADAUSDT.P, database uji `fp_test`, lalu dihapus): selama
  3 menit tidak ada `stream silent` maupun reconnect, tiap koneksi hanya dibuka sekali, dan rekaman berlanjut tanpa
  lubang (1.259 menit, 00:00–20:58 UTC).

Catatan: selama uji penanda, server uji sempat merekam BTCUSDT dan DOGEUSDT ke database utama ~3 menit, bersamaan
dengan server utama yang macet. Yang ditulis hanya menit lengkap hasil repair. Menit 13:55 dicek: id trade-nya cocok
dengan REST.

## C — Absorption (2026-12-03)

Yang diaudit: `absorption()` di `public/orderflow.js`, port dari `big_trade_absorption.pine`.
Skrip: `app/scripts/audit/absorption.js SYMBOL TF BARS`. Bar chart dan print diambil langsung dari kline Binance
(hanya bar yang sudah tutup), beserta taker buy volume (kolom 9) untuk C2.

### C1 — Kesetiaan port: lulus

- **Unit test** `test/orderflow.test.js` (5 test) dengan print sintetis:
  - threshold `mean + k·sd` dihitung dari print `lookback` bar sebelumnya saja, tanpa bar yang sedang dinilai;
  - print yang tepat sama dengan threshold lolos (`>=`), tidak ada bubble selama `lookback` bar pertama;
  - sisi dari body; doji memakai tick rule terhadap close print sebelumnya, dan harga yang tidak berubah mewarisi sisi
    terakhir;
  - bubble di harga print terbesar (yang pertama kalau sama besar), isinya jumlah volume yang lolos; `minVol`
    menyaring jumlah itu.

  Kepekaan dicek dengan mutasi pada salinan kode: `>` menggantikan `>=` (3 test gagal), jendela ikut memuat bar yang
  dinilai (2 gagal), tanpa tick rule turun (1 gagal). `npm test` 38/38.
- **Data asli:** referensi independen yang mengikuti skrip Pine baris per baris (`math.sum(x, lookback)[1]` dijumlah
  langsung per jendela, tidak berjalan) dibandingkan dengan `absorption()` pada input yang sama:

  | Simbol, TF | Bar | Print | Bubble app = referensi |
  |------------|-----|-------|------------------------|
  | BTCUSDT 1h | 400 | 24.000 × 1m | 189 = 189 |
  | BTCUSDT.P 1h | 400 | 24.000 × 1m | 175 = 175 |
  | ETHUSDT 15m | 600 | 9.000 × 1m | 137 = 137 |
  | SOLUSDT.P 4h | 300 | 72.000 × 1m | 246 = 246 |
  | DOGEUSDT 1d | 150 | 43.200 × 5m | 65 = 65 |

  Bar, sisi, harga, dan volume identik di semua bubble.
- **Data app:** riwayat 1m dari `/api/history` sama persis dengan kline Binance selama 72 jam (BTCUSDT, SOLUSDT.P),
  kecuali BTCUSDT mulai 20:39 UTC 2026-12-02: bar 20:39 tidak lengkap dan 20:40 sampai sekarang tidak ada. Server
  utama yang masih menjalankan kode lama berhenti menerima stream lagi (gejala T9).
- **Belum:** perbandingan langsung dengan TradingView. Perlu menambahkan skrip Pine ke akun TradingView pengguna.
  Dua perbedaan yang sudah diketahui dari kode:
  - Tepi kiri: app mulai dari bar pertama yang penuh berisi print, lalu menunggu `lookback` bar. Pine menghitung bar
    tanpa intrabar sebagai kosong, sehingga bisa memberi bubble lebih awal dengan statistik dari lebih sedikit print.
  - Jangkauan di 4h dan 1d (T10, di bawah).

### C2 — Validitas metode (T1): sisi dari body hanya tebakan kasar

Per print, sisi tebakan body dibandingkan dengan taker buy/sell asli. Satu print diberi satu sisi untuk seluruh
volumenya, jadi volume sisi taker yang lebih kecil selalu salah tempat, bahkan dengan sisi yang benar. Angka dalam
kurung adalah batas bawah itu.

| Simbol, TF | Volume salah sisi, semua print | Sisi dominan terbalik | Volume salah sisi, print di dalam bubble | Bubble dengan sisi taker: sama / volume lain / hilang / baru |
|------------|-------------------------------|-----------------------|------------------------------------------|--------------------------------------------------------------|
| BTCUSDT 1h | 41,21% (32,43%) | 32,40% print | 38,38% (32,54%) | 85 / 83 / 21 / 22 dari 189 |
| BTCUSDT.P 1h | 39,22% (35,98%) | 23,46% | 38,64% (36,91%) | 98 / 64 / 13 / 5 dari 175 |
| ETHUSDT 15m | 42,30% (33,55%) | 32,81% | 42,20% (36,36%) | 81 / 30 / 26 / 26 dari 137 |
| SOLUSDT.P 4h | 39,65% (35,26%) | 25,90% | 39,66% (37,01%) | 96 / 137 / 13 / 8 dari 246 |
| DOGEUSDT 1d | 44,60% (36,67%) | 36,85% | 45,14% (35,60%) | 19 / 40 / 6 / 2 dari 65 |

Artinya:
- Tebakan body salah memilih sisi dominan di 23–37% print. Lempar koin salah di 50%.
- Satu sisi per candle 1m sudah membuang 32–37% volume ke sisi yang salah. Tebakan body menambah 3–9 poin lagi.
- 38–45% volume di dalam bubble berasal dari sisi taker yang berlawanan dengan warna bubble. Bubble menandai ledakan
  volume dari dua sisi, bukan agresi satu sisi.
- Kalau sisi diambil dari delta taker (print yang lolos tetap sama), hanya 29–59% bubble yang tetap sama: bar, sisi,
  dan volume. 5–19% bubble hilang.
- Big print belum tentu absorption. Skrip ini tidak memeriksa apakah harga tertahan (lihat C3).

### C3 — Definisi: perlu keputusan

Ada dua skrip bernama "Absorption" di root proyek:
- `big_trade_absorption.pine` (yang diport): print ≥ `mean + 2·sd`, tanpa melihat hasil gerak harga.
- `absorption_detector.pine` (belum diport): effort vs result. Volume ≥ 1,5× rata-rata 20 bar, range candle ≤ 1× ATR
  14, dan delta dari lower timeframe minimal 20% volume, berlawanan dengan posisi close. Contoh: seller agresif, tetapi
  close bertahan di setengah atas candle, berarti buyer pasif menyerap.

Yang kedua cocok dengan arti "absorption" di order flow. Yang pertama lebih tepat disebut "Big Trades".

### T10 — bubble hanya di bar terakhir pada 4h dan 1d

Sudah tercatat di README (Keterbatasan: "Data print dimuat maksimal 40.000 bar"), jadi ini bukan temuan baru. Di sini
dampaknya diukur. `public/chart.js` memuat print sampai `lookback + 200` bar chart, tetapi berhenti di `PRINT_MAX` =
40.000 print.
Diukur dengan BTCUSDT dan aturan pemuatan yang sama:
- 4h: 40.000 print 1m menutup 167 bar. Sesudah 100 bar pemanasan, bubble hanya mungkin di ~66 bar terakhir
  (~11 hari).
- 1d: 40.000 print 5m menutup 139 bar, jadi bubble hanya di ~38 hari terakhir.
- 1h dan lebih kecil tidak kena batas ini. Bubble ada di ~200 bar terakhir, sesuai `printBars`.

Di TradingView, bubble muncul sepanjang jangkauan intrabar Pine yang jauh lebih panjang, jadi di 4h dan 1d app
menampilkan jauh lebih sedikit bubble. Large Orders dan HVN Profile memakai cache print yang sama.

### Ringkasan C

- Port setia: unit test dan 812 bubble pada data asli identik dengan referensi Pine.
- Metodenya lemah untuk sisi: ~40% volume di dalam bubble ada di sisi yang salah, dan 41–71% bubble berubah kalau
  memakai data taker asli.
- Keputusan K1 (dan C3): tetap port Pine, pindah ke data taker (kline kolom 9 atau footprint), atau port
  `absorption_detector.pine`.
- Keputusan baru K7 (T10): naikkan `PRINT_MAX`, atau terima jangkauan pendek di 4h dan 1d.

## K1 — Absorption dan Big Trades dengan data taker (2026-12-03)

Keputusan (pengguna menyerahkan pilihannya): kerjakan dua-duanya, dengan data taker asli.

**Data.** Kline Binance membawa taker buy volume (REST kolom 9, stream `k.V`). Sekarang nilai itu ikut di
`fetchKlines`, stream kline, tabel `candles` (kolom baru `taker_buy`), dan `/api/history` (`takerBuy`). Baris yang
disimpan sebelum perubahan ini bernilai NULL. `history()` mengambil ulang halaman seperti itu dari Binance satu kali
saat halamannya diminta.

**Absorption** (indikator baru, id `absorb`, `IND ABS`): port `absorption_detector.pine`.
- Volume ≥ 1,5× rata-rata 20 bar sebelumnya, range ≤ ATR(14) bar sebelumnya, dan delta melawan posisi close.
- Hasilnya segitiga di bawah bar (bullish) atau di atas bar (bearish); `HA` = heavy, volume ≥ 2,5×.
- Delta diambil dari taker buy bar itu sendiri, jadi tidak butuh print 1m dan tidak kena batas 40.000 print (T10).
- Default `|delta|` 0,1, bukan 0,2. Delta tebakan Pine kira-kira dua kali delta asli. Ambang delta asli yang
  menyaring porsi bar yang sama dengan `|tebakan| ≥ 0,2`: BTCUSDT 1h 0,160; BTCUSDT.P 1h 0,095; ETHUSDT 15m 0,111;
  SOLUSDT.P 4h 0,088; DOGEUSDT 1d 0,103; BNBUSDT 5m 0,113.

**Big Trades** (id tetap `absorption` agar layout dan setting tersimpan terbawa, `IND BIG`): bubble yang sama, tetapi
tiap print dipecah menjadi bagian taker buy dan bagian taker sell. Threshold dihitung dari semua bagian, seperti Pine
menghitung dari semua print. Print tanpa data taker tidak dipakai.

**Uji:**
- `test/orderflow.test.js` (11 test): pemecahan print, jendela `lookback`, `>=`, pemanasan, print tanpa data taker,
  `minVol`; Absorption bullish/bearish/heavy, tiap syarat, ATR Wilder (ATR SMA gagal), rata-rata dan ATR dari bar
  sebelumnya saja, bar yang belum tutup tidak diberi marker. `npm test` 44/44.
- `scripts/audit/absorption.js` pada data Binance, kode app vs referensi independen dari skrip Pine:

  | Simbol, TF | Bar | Big Trades app = referensi | Absorption app = referensi | Absorption: delta asli / tebakan TradingView / keduanya |
  |------------|-----|----------------------------|----------------------------|---------------------------------------------------------|
  | BTCUSDT 1h | 1000 | 250 = 250 | 4 = 4 | 4 / 1 / 0 |
  | BTCUSDT.P 1h | 1000 | 250 = 250 | 0 = 0 | 0 / 0 / 0 |
  | ETHUSDT 15m | 1000 | 250 = 250 | 12 = 12 | 12 / 7 / 4 |
  | SOLUSDT.P 4h | 400 | 250 = 250 | 0 = 0 | 0 / 0 / 0 |
  | DOGEUSDT 1d | 300 | 250 = 250 | 1 = 1 | 1 / 0 / 0 |

- Server uji (database terpisah `fp_test`, lalu dihapus):
  - `takerBuy` di `/api/history` sama dengan Binance pada 500 bar dari DB (BTCUSDT) dan 500 bar langsung (SOLUSDT.P);
  - 999 baris di-NULL-kan: halaman yang diminta terisi ulang dan sama dengan Binance, 499 sisanya menunggu diminta;
  - bar live 1m tersimpan dengan `taker_buy`;
  - di browser, segitiga Absorption tampil di bar yang dihitung (BTCUSDT 5m, 20:05 dan 21:10 UTC), `HA` tampil saat
    ambang heavy diturunkan lewat SET, dan bubble Big Trades tampil.

**Sinyal Absorption jarang**, juga dengan delta tebakan di TradingView. Penyebabnya bar bervolume besar hampir selalu
lebar (1.000 bar terakhir):

| Simbol, TF | Volume ≥ 1,5× | Range ≤ ATR | Keduanya | + delta dan close | rangeMax 1,5 | volMult 1,25 |
|------------|---------------|-------------|----------|-------------------|--------------|--------------|
| BTCUSDT 1h | 175 | 632 | 26 | 4 | 14 | 13 |
| BTCUSDT.P 1h | 199 | 634 | 10 | 0 | 7 | 0 |
| ETHUSDT 15m | 151 | 637 | 32 | 11 | 22 | 20 |
| SOLUSDT.P 4h | 167 | 605 | 6 | 0 | 1 | 0 |
| BTCUSDT 5m | 163 | 625 | 40 | 11 | 27 | 18 |
| DOGEUSDT 1d | 141 | 642 | 14 | 1 | 1 | 2 |

Default lain tetap sama dengan skrip. Melonggarkannya adalah keputusan penyetelan tanpa pembanding kebenaran;
pengguna bisa mengubahnya di SET.

**Belum:** alert Absorption (skrip punya `alertcondition`), dan Large Orders masih memakai sisi dari body.
Alert Absorption: lihat K2.

## K2 — Alert Absorption (2026-12-03)

Permintaan: alert untuk heavy absorption dengan mode yang bisa dinyalakan sendiri-sendiri atau bersama, dan
timeframe yang bisa dipilih.

Keputusan (ditanyakan ke pengguna):

- **Heavy buy absorption** = buyer agresif diserap = `HA` bearish (segitiga di atas bar), sama dengan teks alert skrip
  Pine. Ia dicari di zona **di atas** close: sell imbalance atau HVN. **Heavy sell absorption** = seller diserap =
  `HA` bullish, di zona **di bawah** close: buy imbalance atau HVN.
- **"Di zona"** = range bar `HA` (low–high) menyentuh zona yang terbuka saat bar itu dibuka, dan titik tengah zona ada
  di sisi yang benar dari close.
- **Simbol tanpa rekaman footprint**: mode zona memakai HVN saja.
- **Timeframe zona dipilih terpisah** dari timeframe absorption.

Implementasi:

- `src/absorption-alerts.js`: satu alert per simbol + timeframe (tabel `absorption_alerts`), menyimpan mode, timeframe
  zona, dan setting Absorption, Imbalance Levels, HVN Profile saat disimpan. Setting dari klien dijepit ke batas
  `INPUTS`. Tiap alert dicek 10–15 detik setelah barnya tutup; cek pertama hanya mencatat bar terakhir, jadi bar lama
  tidak dikirim. Mode HEAVY: setiap `HA`; mode ZONA: `HA` di zona; keduanya: setiap `HA`, yang di zona menyebut zonanya.
  Satu pesan per bar.
- Zona dihitung hanya saat ada `HA` baru, dari 500 bar timeframe zona (halaman pertama chart): HVN lewat
  `hvnProfile()` dengan print 1m untuk 300 bar terakhir (maks 40.000, sama dengan chart), imbalance lewat
  `footprint.imbalance()` + `levels()`. Tiap zona membawa rentang waktu terbukanya: dari bar pembuatnya tutup (HVN:
  periodenya selesai) sampai bar zona yang menyentuhnya tutup. `hvnProfile()` kini menandai kotak zona dengan `born`.
- UI: SET ABSORPTION → ALERT ABSORPTION (timeframe absorption, mode HEAVY, mode ZONA, timeframe zona, SIMPAN; baris
  alert simbol ini, klik = hapus). F3 ALERT dan panel samping menampilkan `ABS`.

Batas: status zona dibaca pada resolusi timeframe zona. Jika timeframe zona lebih besar dari timeframe absorption,
zona yang sudah tersentuh lebih awal di bar zona yang sama masih dihitung terbuka sampai bar zona itu tutup.

Verifikasi:

- 10 test baru (`test/absorption-alerts.test.js`): rentang waktu zona imbalance dan HVN, sisi dan posisi zona, range
  menyentuh zona, zona harus terbuka saat bar dibuka, penjepitan setting. 7 mutasi pada kode zona dan sentuhan,
  semuanya tertangkap. `npm test` 54/54.
- Replay modul asli dengan jam tiruan (cek pertama 28 Nov 22:15:10 UTC, cek kedua 22:30:10, data Binance + zona imbalance
  dari server utama): cek pertama tidak mengirim apa pun; mode ZONA 15M mengirim "BTCUSDT 15M: HEAVY absorption
  bullish (seller diserap) di Imbalance Support 15M 59270.00–59300.00"; mode ZONA 1H tidak mengirim (tidak ada zona);
  mode keduanya pada `HA` bearish 29 Nov 06:30 tanpa zona mengirim pesan heavy tanpa zona.
- `HA` dengan setting default pada 500 bar terakhir: BTCUSDT 15m 2 (1 di zona 15m), ETHUSDT 15m 2, XRPUSDT 15m 6
  (1 di zona 15m), SOLUSDT 15m 0, BTCUSDT 5m 0, ETHUSDT 5m 0, BTCUSDT/ETHUSDT/SOLUSDT 1h 0. Belum ada contoh nyata
  `HA` di HVN; logika HVN diuji di test.
- Server uji (database `fp_test`, token uji acak, tanpa Telegram, 0 perangkat push):
  - API menolak tanpa token (401), tanpa mode, timeframe zona salah, simbol tak dikenal, timeframe salah (400);
    simpan ulang simbol + timeframe yang sama mengganti setting;
  - di browser: form ALERT ABSORPTION terisi dari alert yang ada, SIMPAN membuat alert 5M HEAVY + ZONA 15M, klik baris
    menghapusnya, tanpa mode muncul "PILIH MODE: HEAVY, ZONA, ATAU KEDUANYA"; F3 ALERT dan panel samping menampilkan
    baris `ABS`;
  - live 1m dengan ambang longgar (volLen 2, volMult 1, heavyMult 1, rangeMax 10, |delta| 0,01): BTCUSDT (direkam,
    HEAVY + ZONA 1M) mengirim tepat 3 kali, untuk 3 `HA` yang ditandai `absorption()` sejak alert dibuat (22:07,
    22:10, 22:12 UTC); DOGEUSDT (HEAVY) dan ETHUSDT.P (non-base, ZONA 5M, HVN saja) tanpa `HA` baru, tanpa kiriman,
    tanpa error. Jalur ETHUSDT.P dengan zona juga dijalankan lewat replay jam tiruan (`candles.js` asli, `HA` 21:42):
    mode keduanya mengirim pesan heavy, mode ZONA 1M/5M/15M tidak ada zona, tanpa error.
  - `fp_test` dihapus, server uji dihentikan.
