# Rancangan audit: footprint, Imbalance Levels, Absorption

Tanggal: 2026-12-02. Status: rancangan, belum dijalankan.
Tujuan: membuktikan dengan angka bahwa footprint dan dua turunannya dihitung benar, bukan sekadar "terlihat wajar".
Kode yang diaudit: `app/src/footprint.js`, `app/src/archive.js`, `app/src/binance.js`, `app/public/footprint.js`,
`app/public/imbalance.js`, `app/public/orderflow.js`.

## 0. Temuan awal dari membaca kode

Ini hipotesis. Audit di bawah membuktikan atau membantahnya.

| # | Temuan | Lokasi | Dampak |
|---|--------|--------|--------|
| T1 | **Absorption tidak memakai footprint.** Indikator ini port dari `big_trade_absorption.pine`: "print" = candle 1m, dan seluruh volume satu candle dihitung sebagai buy atau sell menurut arah body (doji: tick rule). Data taker asli tidak dipakai. Kline Binance sebenarnya membawa *taker buy volume* (kolom 9), tetapi `fetchKlines` membuangnya. | `public/orderflow.js:61`, `src/binance.js:63` | Sisi buy/sell bisa salah untuk sebagian volume. Hasilnya "print besar", belum tentu absorption. **Diukur di C2:** 38–45% volume di dalam bubble ada di sisi yang salah (laporan C). **Diperbaiki 2026-12-03 (K1):** sisi dari taker buy volume kline; bubble ini sekarang bernama Big Trades, dan Absorption adalah port `absorption_detector.pine`. |
| T2 | **Imbalance Levels default `ticks = AUTO`** (satu level = satu baris footprint, BTC $5), sedangkan DLL ATAS memakai 1 tick per level. Sudah disengaja (1 tick menghasilkan ratusan zona kecil), tetapi zona tidak sebanding dengan ATAS kecuali `ticks = 1`. | `src/footprint.js:361` | Perbandingan dengan ATAS/TradingView harus memakai `ticks = 1`. |
| T3 | **Batas zona memakai tepi bawah baris.** Zona buy = `[harga baris start, harga baris last+1]`, dan harga baris = tepi bawah. Dengan 1 tick selisihnya 1 tick. Dengan baris $5, tepi atas zona kurang sampai satu baris. Zona sell = `[start-1, last]`, geser satu level ke bawah seperti di DLL (B1). | `public/imbalance.js:39-40`, `src/footprint.js:268` | Touch rule bisa terpicu lebih cepat atau lambat satu baris. |
| T4 | **Dua definisi imbalance di layar yang sama.** Sorotan diagonal di footprint (rasio 300%) menghitung baris kosong sebagai 0 dan sisi lawan 0 sebagai imbalance. Imbalance Levels melewati level kosong (aturan DLL). | `public/footprint.js:124-125` vs `public/imbalance.js:8` | Sel tebal di footprint tidak selalu cocok dengan zona Imbalance. |
| T5 | **Lubang data tidak ditandai.** Kalau repair gagal atau melebihi 300 halaman (300k trade), bar ditulis tidak lengkap sampai arsip harian menggantinya keesokan hari. Chart dan Imbalance tidak memberi tanda. | `src/footprint.js:154-166` | Footprint dan zona hari ini bisa kurang volume tanpa ketahuan. **Diperbaiki 2026-12-02/03:** lubang direpair penuh dan ditandai di chart (laporan T5 + T8, K6). |
| T6 | **Volume dijumlah sebagai float64**, lalu dibulatkan ke 1e-8 untuk client. | `src/footprint.js:35`, `:72` | Wajar, tetapi audit perlu toleransi, bukan kesamaan persis. |
| T7 | **Terjawab di A1:** volume perp lengkap, tetapi `T` aggTrade futures = waktu trade pertama dalam agregat, sehingga sedikit volume bisa masuk ke bar sebelah. | `src/binance.js:130` | Lihat [laporan](audit-footprint-report.md). |
| T8 | **Ditemukan di A1:** simbol tanpa data live tidak di-repair saat start (arsip diimpor sesudah titik lanjut dibaca), jadi hari berjalan kosong sampai arsip besok. | `src/footprint.js:320`, `:347` | Lihat laporan. **Diperbaiki 2026-12-02** (laporan T5 + T8). |
| T9 | **Ditemukan 2026-12-02:** stream WebSocket tanpa deteksi koneksi mati (laptop sleep). | `src/binance.js` | **Diperbaiki 2026-12-03** (laporan T9). |
| T10 | **Diukur di C1** (sudah tercatat di README): cache print chart berhenti di 40.000 print, jadi bubble di 4h hanya ada di ~66 bar terakhir dan di 1d ~38 bar. | `public/chart.js:199` | Lihat laporan C. Kini hanya Big Trades, Large Orders, dan HVN; Absorption baru tidak memakai print. |

## 1. Rantai perhitungan yang diaudit

```
aggTrade WS / REST repair / arsip CSV            (binance.js:130, binance.js:70, archive.js:61)
  -> sisi: isSell = m (buyer maker = taker jual)
  -> bucket waktu: floor(T / tf), UTC
  -> level: per tick round(p / tick)   -> fp_minutes   (dasar Imbalance)
            per baris floor(p / step)  -> fp_bars      (dasar chart)
  -> encode/decode biner -> API dense (dibulatkan 1e-8)
  -> client: gabung k baris, POC, delta, sorotan diagonal 300%       (public/footprint.js)
  -> Imbalance: fp_minutes per bar -> kelompok `ticks` -> detect -> cache
                -> client: filter close + touch rule                  (public/imbalance.js)

Absorption (cabang terpisah, BUKAN dari footprint):
  kline 1m -> sisi menurut body -> mean + k*stdev print 100 bar sebelumnya -> bubble   (public/orderflow.js)
```

## 2. Pembanding kebenaran (oracle)

| Oracle | Isi | Kekuatan |
|--------|-----|----------|
| O1. Kline REST Binance | Per bar: `volume`, `takerBuyBaseVolume`, high, low | Paling murah dan independen. Σ(buy+sell) harus = volume, Σbuy harus = taker buy. |
| O2. Arsip aggTrades (data.binance.vision) | Semua trade satu hari, beserta checksum | Hitung ulang footprint secara independen, per level. |
| O3. Rekaman live sebelum diganti arsip | Salinan `fp_minutes` kemarin sebelum `importDay` | Mengukur kehilangan data di jalur live (lubang, trade telat). |
| O4. IL `Imbalance Levels.dll` (REA) | Aturan asli ATAS | Kebenaran aturan Imbalance. |
| O5. TradingView Pine | `imbalance_levels.pine` (`request.footprint`, perlu Premium) dan `big_trade_absorption.pine` pada `BINANCE:BTCUSDT` | Pembanding hasil akhir di bar yang sama. |
| O6. CoinGlass (visual saja) | Footprint BTC | Lemah: baris dan sumber bisa beda. Hanya sanity check. |

Referensi hitung ulang (A2, B2) ditulis **terpisah dari kode app**: tidak meng-import `src/` atau `public/`, dan
memakai aritmetika integer (qty × 1e8 sebagai BigInt). Bug yang sama tidak boleh ikut tersalin ke pembanding.

## 3. Langkah audit

### Fase A — Data footprint

- **A1. Invariant vs kline (O1).** Skrip `app/scripts/audit/klines.js SYMBOL TF FROM TO`. Per bar dari `/api/footprint`:
  - `|Σ(buy+sell) − volume| ≤ 1e-8 × max(1, volume)`
  - `|Σbuy − takerBuyBaseVolume|`, dengan toleransi yang sama
  - level terendah memuat `low`, level tertinggi memuat `high`

  Jalankan pada BTCUSDT, BTCUSDT.P, dan SOLUSDT.P, di semua TF 1m..1d, untuk 2 hari dari arsip plus hari ini (live).
  Laporan berisi % bar lulus dan daftar bar gagal beserta selisihnya.
- **A2. Hitung ulang dari arsip (O2).** Untuk satu hari, footprint per `(tf, ts, level)` dihitung ulang dari CSV,
  baik per baris (`step`) maupun per tick. Dibandingkan dengan `fp_bars` dan `fp_minutes`. Jumlah trade (`bn`, `sn`)
  harus persis sama.
- **A3. Live vs arsip (O3).** Simpan salinan `fp_minutes` hari D sebelum arsip D terbit, lalu bandingkan setelah
  import. Hasilnya: % volume yang hilang atau berbeda di jalur live. Butuh satu malam.
- **A4. Uji gangguan.** Untuk tiap skenario, jalankan A1 pada bar yang terdampak:
  - (a) server dimatikan di tengah menit, hidup lagi 2 menit kemudian
  - (b) jaringan putus 1 menit
  - (c) lubang lebih besar dari batas repair (batas diturunkan untuk tes)

  Harapan: (a) dan (b) lulus setelah repair. (c) tercatat sebagai lubang sampai arsip, yaitu T5.
- **A5. Batas.** Diuji dengan unit test:
  - trade tepat di awal bucket
  - harga tepat di batas baris (epsilon `1e-9`)
  - open time 4h dan 1d sama dengan kline Binance
  - spot memakai µs, futures memakai ms
- **A6. Tampilan client.** Unit test `FootprintLayer.rows()`:
  - gabungan k baris
  - `g0` dan `n`
  - POC saat seri
  - `maxDelta`

  Plus cek bahwa bar yang baru tutup disegarkan 15 detik kemudian dengan trade telat.

### Fase B — Imbalance Levels

- **B1. Paritas DLL (O4).** Dekompilasi ulang DLL dengan REA. Untuk tiap aturan, cocokkan bukti IL dengan baris di
  `imbalance.js`:
  - level kosong dilewati
  - `>` ketat
  - rasio saat sisi lawan 0
  - `IgnoreZeroValues`
  - batas zona buy/sell
  - definisi volume zona
  - filter close
  - touch rule (`low ≤ top`, `high ≥ bottom`)
  - kapan zona mulai berlaku
  - bar yang sedang terbentuk

  Tambah golden test untuk aturan yang belum tercakup.
- **B2. Hitung ulang dari arsip.** Implementasi referensi independen dengan `ticks = 1` dan `ticks = AUTO`. Zona per
  bar dibandingkan dengan `/api/imbalance`: top, bottom, rasio, dan volume harus persis sama.
- **B3. Konsistensi minute → bar.** Untuk `ticks × tick = step`, Σ `fp_minutes` dalam satu bar (dikelompokkan) harus
  sama dengan `fp_bars` bar itu.
- **B4. Cache.** Pakai skenario A4. Bar yang sudah di-cache sebagai final saat repair masih berjalan harus dihitung
  ulang setelah menit telat ditulis (`footprint.js:189`). Zona sesudah repair harus sama dengan B2.
- **B5. Hasil akhir di chart.** `levels()` diuji dengan replay bar (close dan touch). Kalau ada TradingView Premium:
  bandingkan zona `ticks = 1` dengan `imbalance_levels.pine` (O5) pada 200 bar BTCUSDT 15m.
- **B6. Ukur T3 dan T4.** Hitung berapa touch yang berubah kalau tepi atas zona memakai tepi atas baris. Hitung
  berapa sel tebal di footprint yang tidak cocok dengan zona.

### Fase C — Absorption

- **C1. Kesetiaan port.** Unit test dengan print sintetis:
  - jendela lookback (bar sebelumnya saja)
  - threshold `mean + k·sd`
  - sisi dari body, doji memakai tick rule
  - `minVol`
  - harga = print terbesar

  Lalu bandingkan bubble (bar dan volume) dengan `big_trade_absorption.pine` di TradingView, BINANCE:BTCUSDT 1H.
  Sumber 1m-nya sama, jadi angkanya harus sama.
- **C2. Validitas metode (T1).** Untuk tiap print 1m, bandingkan sisi tebakan body dengan taker buy/sell asli
  (kline kolom 9, atau `fp_minutes`). Hasilnya: % volume yang salah sisi, dan berapa bubble yang berubah sisi atau
  hilang kalau memakai data taker. Ini hanya pengukuran. Perbaikannya keputusan terpisah.
- **C3. Definisi.** Ada dua skrip "absorption": `big_trade_absorption.pine` (sudah diport, print besar) dan
  `absorption_detector.pine` (effort vs result, belum diport). Pastikan yang dimaksud memang yang pertama.

## 4. Kriteria lulus

| Cek | Lulus |
|-----|-------|
| A1 volume dan taker buy vs kline | 100% bar dari arsip; ≥ 99,9% bar live (sisanya harus dijelaskan oleh lubang yang tercatat) |
| A2 / B2 hitung ulang dari arsip | Selisih 0 untuk jumlah trade; ≤ 1e-8 untuk volume; zona identik |
| A3 live vs arsip | Volume hilang ≤ 0,1% per hari, dan setiap selisih bisa ditunjuk penyebabnya |
| A4 gangguan | (a) dan (b) lulus A1 setelah repair; (c) terdeteksi |
| B1 | Setiap aturan punya bukti IL dan golden test |
| B5 (jika ada Premium) | Zona `ticks = 1` sama di ≥ 95% bar; selisihnya dijelaskan |
| C1 | Bubble sama dengan Pine di bar yang dibandingkan |
| C2 | Hanya dilaporkan, untuk bahan keputusan |

## 5. Output

- Skrip: `app/scripts/audit/` (kline invariant, hitung ulang dari arsip, dump/compare live vs arsip).
- Unit test baru di `app/test/`: batas bucket, `rows()`, golden test tambahan Imbalance, absorption.
- Laporan: `docs/audit-footprint-report.md` berisi angka per cek, bar yang gagal, dan penyebabnya.
- Perbaikan dikerjakan **sesudah** laporan, satu per satu, masing-masing dengan tes yang mereproduksi masalahnya.

## 6. Urutan

1. A1: murah dan menangkap sebagian besar kesalahan data.
2. A2, B1, B2, B3: hitung ulang dan paritas aturan.
3. C1, C2: absorption.
4. A5, A6: unit test batas dan tampilan.
5. A3, A4, B4: butuh waktu (satu malam untuk arsip) dan server tes.
6. B5: hanya jika ada TradingView Premium.

## 7. Keputusan yang dibutuhkan

- **K1.** Absorption: tetap port Pine (print besar, sisi dari body) atau dipindah ke data taker asli/footprint? Diputuskan setelah C2.
  **Diputuskan 2026-12-03:** dua-duanya dengan data taker kline. Big Trades = bubble lama, Absorption = port
  `absorption_detector.pine` (laporan K1).
- **K2.** Default `ticks` Imbalance: AUTO (baris footprint) atau 1 (sama dengan DLL)?
- **K3.** Batas zona dengan baris > 1 tick: tetap tepi bawah, atau ikut tinggi baris? Diputuskan setelah B6.
- **K4.** Apakah ada akun TradingView Premium untuk B5?
- **K7.** Jangkauan print di 4h dan 1d (T10): naikkan `PRINT_MAX`, atau terima bubble hanya di bar terakhir?
