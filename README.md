# Chart Terminal (crypto)

Terminal trading pribadi bergaya command line (amber di atas hitam) untuk pasar spot dan perpetual futures
(USDⓈ-M) Binance. Perpetual memakai akhiran `.P` seperti di TradingView: `BTCUSDT.P`.
Dibuka dari laptop (browser atau aplikasi terpasang) dan iPhone (ikon di Home Screen), hanya
untuk perangkat Anda lewat Tailscale. Tidak perlu domain.

- **F1 CHART**: candlestick + volume live, 6 timeframe (1m–1D), scroll mundur tanpa batas, waktu lokal.
  Toolbar klik di atas chart: cari simbol, timeframe, menu indikator, ★ watchlist, + alert.
  **Alat gambar** di rail kiri (di HP buka lewat **✎ GAMBAR**), seperti TradingView: trend line, ray, extended
  line, arrow, horizontal line/ray, vertical line, parallel channel, fib retracement (0 di titik kedua, 1 di titik
  pertama), rectangle, text, price range, date & price range, long/short position (zona target/stop, % dan
  risk/reward). Pilih alat lalu klik/tap chart per titik. Dengan mouse, titik jatuh saat tombol ditekan dan chart
  tidak ikut bergeser; waktu menempel ke tengah bar. Arahkan mouse ke gambar untuk melihat handle-nya, seret handle
  atau badannya, `Ctrl`+seret badan membuat salinan. Gambar terpilih menandai harga dan waktunya di sumbu. Bar di atas
  chart mengubah warna, tebal, garis putus, kunci, hapus; ⚙ atau **dobel klik gambar** membuka setting (gaya, teks,
  koordinat harga + waktu). **Magnet** 3 mode: mati, lemah (O/H/L/C dalam 50 px), kuat (selalu); tahan `Ctrl` untuk
  membalik (mati jadi kuat, lemah/kuat jadi mati). `Shift` saat menaruh titik atau menyeret handle mengunci garis ke
  0/45/90°, saat menyeret badan mengunci ke satu sumbu. Panah menggeser gambar terpilih 1 bar / 1 tick. Rail juga punya
  kunci semua, sembunyikan semua, undo/redo (`Ctrl+Z` / `Ctrl+Y`), hapus semua. `Delete` menghapus gambar terpilih,
  `Esc` batal. Perilaku TradingView yang ditiru dan bedanya: [docs/drawings-tradingview.md](docs/drawings-tradingview.md). Disimpan per simbol, ikut
  pindah antar timeframe; posisi long/short lama ikut terbawa. Setelah `LOGIN`, gambar tersinkron lewat server
  (`/api/drawings`), jadi laptop dan iPhone melihat gambar yang sama.
  Indikator dihitung di browser: SMA 20, EMA 50, Bollinger 20/2, RSI 14, MACD 12/26/9, plus order flow
  hasil port dari script Pine di root repo: **HVN Profile**, **Large Orders**, **Big Trades**, **Absorption**.
  **Absorption** (`absorption_detector.pine`): volume ≥ 1,5× rata-rata 20 bar, candle tidak lebih lebar dari ATR,
  dan taker agresif ke satu arah tetapi close bertahan melawannya. Hasilnya segitiga di bawah bar (seller diserap) atau
  di atas bar (buyer diserap); `HA` = heavy, volume ≥ 2,5×. Sinyalnya jarang: 0–12 per 1000 bar pada data uji.
  INDIKATOR ▾ → SET ABSORPTION → **ALERT ABSORPTION**: push untuk `HA` pada timeframe yang dipilih. Mode **HEAVY**:
  setiap `HA`. Mode **ZONA**: `HA` yang range bar-nya menyentuh zona terbuka di timeframe zona yang dipilih: buyer
  diserap di zona sell imbalance / HVN di atas close, seller diserap di zona buy imbalance / HVN di bawah close
  (simbol tanpa rekaman footprint: HVN saja). Kedua mode bisa aktif bersama; `HA` di zona menyebut zonanya.
  **Big Trades** (`big_trade_absorption.pine`, dulu bernama Absorption): bubble untuk print 1m yang besar, per sisi.
  Keduanya memakai volume taker buy asli dari kline Binance, bukan sisi yang ditebak dari body candle seperti di Pine.
  **▦ FOOTPRINT**: volume taker sell × buy per level harga tiap bar (warna delta, POC bergaris, imbalance
  diagonal 300% tebal). Zoom menentukan detail: candle → kolom warna → angka. **ROW ▾** memilih tinggi baris
  (AUTO ikut zoom, atau ×1…×25 dari step server, BTC = 5 USD).
  **IMBALANCE LEVELS** (port `Imbalance Levels.dll`, sama dengan `../imbalance_levels.pine`): zona support hijau /
  resistance merah dari imbalance diagonal bertumpuk, label `6.5x | 120k`, berhenti saat disentuh harga. Dihitung
  server dari footprint per tick; tampil di mode candle maupun footprint. INDIKATOR ▾ → SET → **ALERT SENTUH
  ZONA** untuk push saat harga menyentuh zona terbuka simbol + timeframe itu.
  **DOM (LEVEL 2)** (`DOM`): order book live sebagai kolom di kanan pane harga, seperti MBO DOM di ATAS. ATAS
  menggambar satu blok per order kalau feed-nya market-by-order (mis. CME), dan satu blok per harga kalau feed-nya
  Level 2. Binance hanya punya Level 2, jadi tiap bar = total size asli di satu level (hijau bid, merah ask), tanpa
  jumlah order dan tanpa blok tebakan. Simbol `DEPTH_SYMBOLS` (bawaan BTCUSDT dan BTCUSDT.P) memakai book penuh
  yang direkam server: server tetap tersambung ke stream `@depth@100ms`, jadi ikut mencatat level jauh dari harga
  (BTC sampai ±50% lebih, setelah beberapa menit), lalu mengirimnya tiap detik per bucket harga tetap (BTC $10).
  Kanan atas kolom menulis `DOM SERVER SEJAK jam:menit` (sejak kapan book dipelajari) plus jumlah level stale
  kalau ada; bagian bar yang stale (belum dikonfirmasi lagi sejak sinkron ulang atau restart server) digambar
  redup, dan tooltip-nya menulis berapa yang stale. Simbol lain diambil browser langsung dari Binance (snapshot spot 5000 level, perp 1000 level per sisi)
  dengan label `DOM: RENTANG SNAPSHOT SAJA`, dan sinkron ulang kalau ada update yang hilang. Satu baris = MERGE
  bucket (book server, BTC 1 = $10) atau MERGE tick (simbol lain); kalau baris jadi lebih tipis dari 3 px saat
  zoom out, baris itu digabung lagi per 1-2-5. Angka tertulis di baris setinggi ≥ 10 px dan di N baris terbesar
  yang tampak (yang bertabrakan: hanya yang lebih besar). Arahkan mouse ke bar untuk harga, size (koin dan USD),
  dan jam update terakhir (book server tanpa jam). Selama DOM menyala, chart memberi ruang kosong di kanan selebar
  kolom, jadi candle dan heatmap terbaru tidak tertutup. SET: **SATUAN** KOIN atau USD (size × harga tengah
  baris; dipakai untuk lebar bar, angka, dan sorotan), sorot baris ≥ nilai, **GABUNG BUCKET PER BARIS** (1–10),
  **ANGKA DI N BARIS TERBESAR** (bawaan 5), dan lebar kolom.
  **LIQUIDITY HEATMAP** (`HEAT`): book yang sama direkam tiap detik dan digambar di belakang candle seperti
  Bookmap: makin terang makin tebal size di harga itu (relatif ke persentil 98 yang tampak, jadi satu tembok
  raksasa tidak membuat yang lain gelap semua). DOM dan heatmap
  memakai satu koneksi. SET filter: **AUTO** (10% level terbesar di book saat itu), **KOIN** (size ≥ N koin dasar,
  mis. BTC), atau **USD** (harga × size ≥ N dolar). Ambang yang dipakai tertulis di kiri atas pane. Untuk
  `DEPTH_SYMBOLS` server juga menyimpan book tiap menit, jadi heatmap langsung berisi riwayat 300 candle terakhir
  (satu kolom per candle = book saat candle itu tutup, seperti CoinGlass), tetap ada setelah reload dan sama di
  semua perangkat; sesudahnya kolom live per detik.
- **F2 SCREEN**: semua pair per quote asset (USDT, IDR, …), urut per kolom, filter, volume minimum.
- **F3 ALERT**: alert harga sekali-picu, alert sentuh zona Imbalance (`IMB`) dan alert Absorption (`ABS`) + notifikasi push ke iPhone dan
  laptop (Telegram opsional).
- **F4 WATCH**: watchlist per perangkat dengan harga, % 24 jam, high/low, volume live.
- **Semua bisa lewat klik.** Baris perintah di bawah tetap ada sebagai jalan pintas opsional (`HELP`).

## Perintah

| Perintah | Fungsi |
|---|---|
| `BTC`, `SOL/IDR`, `PEPE 15M`, `BTCUSDT.P` | Buka chart (simbol mana pun, timeframe opsional; `.P` = perpetual) |
| `1M` `5M` `15M` `1H` `4H` `1D` | Ganti timeframe |
| `IND` · `IND RSI` · `IND HVN` · `IND MACD OFF` | Daftar / nyalakan / matikan indikator (juga `LARGE`, `BIG`, `ABS`) |
| `ADD PEPE` · `DEL PEPE` | Tambah / hapus dari watchlist |
| `ALERT 65000` · `ALERT BTC 65000 tembus ATH` | Alert untuk chart aktif / simbol lain; arah naik/turun otomatis |
| `RM 3` | Hapus alert #3 |
| `SCREEN IDR` · `SCREEN USDT.P` · `SORT CHG` · `FILTER PEPE` · `MINVOL 1M` | Screener (`USDT.P` = perpetual) |
| `LOGIN` · `LOGOUT` | Masukkan admin token (tidak tampil di layar) |
| `NOTIF ON` · `NOTIF TEST` · `NOTIF OFF` | Notifikasi di perangkat ini |
| `CLEAR` | Bersihkan output |

Tombol: **F1–F4** pindah tampilan, **/** ke baris perintah, **↑ ↓** riwayat perintah, **Esc** batal.
Di iPhone, F1–F4 berupa tombol di atas layar.

## Arsitektur

```
Binance WS spot + futures (1 koneksi per pasar, stream sesuai ditonton) ┐
Binance REST spot + futures (klines, exchangeInfo, ticker 24h) ────────┤
Binance aggTrade WS + arsip harian data.binance.vision (footprint) ─────┤
                                                                       ▼
                          app (Node 22) ── Postgres 17 (candles, footprint, alerts, push, settings)
                          symbols · candles · footprint · gateway WS · screener · alerts · push
                                       │ 127.0.0.1:3000
                          tailscale serve (HTTPS *.ts.net, hanya tailnet Anda)
                                       │
            laptop (browser / app terpasang)      iPhone (Home Screen app)
                                                   ▲
            Apple / Google push service ───────────┘  notifikasi alert, juga saat VPN mati
```

Padanan dengan temuan analisis TradingView (`../ANALISIS_TRADINGVIEW.md`):

| TradingView | Terminal ini |
|---|---|
| WebSocket `data.tradingview.com`, sesi `cs_*` / `qs_*` | `/ws`: `{op:"sub"}` untuk bar, `{op:"quotes"}` untuk quote |
| `quote_add_symbols` / `quote_remove_symbols` | Gateway menambah/melepas stream Binance sesuai yang ditonton |
| `resolve_symbol` → pricescale/minmov | `/api/symbol`, tick size dari `exchangeInfo` |
| `symbol_search/v3` | `/api/search?q=` |
| `timescale_update` + `du`, lalu `request_more_data` | `/api/history?before=`, lalu pesan `bar` live |
| Studi server-side (`create_study`) | Indikator dihitung di browser |
| Scanner `/{market}/scan` | `/api/screener?quote=` |
| pricealerts + notifikasi | `/api/alerts` + Web Push (`/api/push/*`) |

## Pasang di VPS (mode privat, tanpa domain)

Contoh untuk Ubuntu 24.04.

1. **Akun Tailscale** (gratis untuk pribadi) di tailscale.com. Di admin console → **DNS**: aktifkan
   **MagicDNS** dan **HTTPS Certificates**.

2. **User non-root + SSH key** (sebagai root):
   ```bash
   adduser deploy && usermod -aG sudo deploy
   ```
   Dari laptop: `ssh-copy-id deploy@IP_VPS`. Pastikan login dengan key **berhasil dulu**, baru matikan
   login password (kalau dibalik, Anda bisa terkunci):
   ```bash
   printf 'PasswordAuthentication no\nPermitRootLogin no\n' | sudo tee /etc/ssh/sshd_config.d/00-hardening.conf
   sudo systemctl restart ssh
   ```

3. **Firewall**: cukup SSH. Port 80/443 **tidak** dibuka.
   ```bash
   sudo ufw allow OpenSSH && sudo ufw enable
   ```

4. **Docker dan Tailscale** (skrip resmi masing-masing):
   ```bash
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker deploy      # logout-login agar berlaku
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up                   # buka link yang muncul, login
   ```

5. **Kode**: push folder `mvp/` ke repo Git Anda, lalu di VPS:
   ```bash
   git clone <url-repo-anda> terminal && cd terminal
   cp .env.example .env
   sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" .env
   sed -i "s/^ADMIN_TOKEN=.*/ADMIN_TOKEN=$(openssl rand -hex 24)/" .env
   nano .env    # isi VAPID_SUBJECT dengan email Anda: mailto:anda@contoh.com
   ```

6. **Jalankan dan terbitkan ke tailnet**:
   ```bash
   docker compose up -d --build
   docker compose logs -f app          # tunggu: listening on :3000, gap fill done
   sudo tailscale serve --bg http://127.0.0.1:3000
   ```
   Perintah terakhir mencetak alamat seperti `https://vps.nama-tailnet.ts.net`. Alamat itu hanya bisa
   dibuka dari perangkat yang login ke tailnet Anda.

7. **Ambil admin token** untuk LOGIN: `grep ADMIN_TOKEN .env`

**Update**: `git pull && docker compose up -d --build` (tailscale serve tetap jalan).

**Backup** (pasang di cron harian, simpan salinan di luar VPS):
```bash
docker compose exec -T db pg_dump -U market market | gzip > backup-$(date +%F).sql.gz
```

**Region VPS**: dekat server Binance (Singapura/Tokyo). Binance menolak sebagian region (mis. AS);
kalau log app berisi `HTTP 451`, pindah region. API futures punya daftar blokir sendiri: cek dulu dari VPS
dengan `curl -s https://fapi.binance.com/fapi/v1/ping` (harus `{}`). Kalau diblokir, app tetap jalan
dengan spot saja dan log berisi `perpetual futures unavailable`.

## Pakai di laptop

1. Pasang Tailscale, login dengan akun yang sama.
2. Buka alamat `https://….ts.net`. Di Chrome/Edge, klik ikon **Install** di address bar agar terminal
   terbuka di jendela sendiri seperti aplikasi.
3. Ketik `LOGIN`, tempel admin token, Enter. Lalu `NOTIF ON` kalau ingin notifikasi di laptop.

## Pasang di iPhone (iOS 16.4+)

1. Pasang aplikasi **Tailscale** dari App Store, login, nyalakan VPN. Agar tersambung otomatis, aktifkan
   **VPN On Demand** di aplikasinya.
2. Buka alamat `https://….ts.net` di **Safari** → tombol **Share** → **Add to Home Screen**.
3. Buka terminal dari **ikon di Home Screen** (bukan dari Safari).
4. Ketik `LOGIN`, tempel admin token.
5. **F3 ALERT** → ketuk **AKTIFKAN NOTIFIKASI** → **Allow**. Lalu ketuk **TES NOTIFIKASI**.

Notifikasi dikirim lewat layanan push Apple, jadi tetap masuk walaupun Tailscale sedang mati. Tailscale
hanya perlu aktif saat membuka terminal (misalnya setelah mengetuk notifikasi).

## Mode publik dengan domain (opsional)

Kalau suatu saat ingin dibuka tanpa Tailscale: arahkan A record domain ke IP VPS, isi `DOMAIN` di `.env`,
buka port 80/443 di ufw, lalu `docker compose --profile public up -d`. Caddy mengurus HTTPS.

## Jalankan lokal di Windows (sekali klik)

Butuh Node 22+. Tidak perlu Docker atau PostgreSQL terpasang.

Klik dua kali `start.cmd` (atau `.\start.ps1` di PowerShell). Run pertama mengunduh PostgreSQL portable ke
`.local\pg` (±160 MB bersama datanya), membuat database di `.local\pgdata`, dan membuat `.env` dengan password
serta admin token acak. Setiap run menyalakan PostgreSQL (port 5433, hanya localhost), lalu server, lalu membuka
http://localhost:3000. Admin token untuk `LOGIN` dicetak di jendela itu.

- **Berhenti:** `Ctrl+C` di jendela itu; PostgreSQL ikut berhenti. Kalau jendela ditutup dengan X, PostgreSQL
  tetap jalan di latar belakang dan dihentikan pada run berikutnya saat keluar.
- **Tanpa membuka browser:** `.\start.ps1 -NoBrowser`.
- **Reset data:** hentikan dulu, lalu hapus folder `.local\pgdata` (atau `.local` seluruhnya).

## Jalankan lokal dengan PostgreSQL sendiri

Butuh Node 22+ dan Postgres yang sudah jalan.

```powershell
cd app
npm install
$env:PGHOST="localhost"; $env:PGUSER="postgres"; $env:PGPASSWORD="..."; $env:PGDATABASE="postgres"; $env:ADMIN_TOKEN="tes-lokal"
node src/index.js
```
Buka http://localhost:3000. Push notification juga jalan di `localhost` pada Chrome/Edge.
Tes aturan Imbalance Levels, geometri alat gambar, merge sinkron gambar, order book DOM (termasuk book server: level stale dan bucket), dan filter heatmap (tanpa database): `npm test` di folder `app`.

## Konfigurasi

| Variabel | Default | Keterangan |
|---|---|---|
| `POSTGRES_PASSWORD` | (wajib) | Hanya berlaku saat volume DB pertama dibuat |
| `ADMIN_TOKEN` | kosong | Kunci pemilik untuk alert dan notifikasi. Kosong = fitur mati |
| `SYMBOLS` | 8 pair USDT | Simbol dasar: disimpan di DB, watchlist awal. Boleh perpetual (`BTCUSDT.P`). Simbol salah → app berhenti |
| `VAPID_SUBJECT` | `mailto:admin@example.com` | Kontak Anda untuk layanan push. Kunci VAPID dibuat otomatis dan disimpan di DB |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | kosong | Opsional: salinan alert ke Telegram |
| `DOMAIN` | `:80` | Hanya untuk `--profile public` |
| `PORT` | `3000` | Port app di dalam container |
| `BINANCE_REST_URL`, `BINANCE_WS_URL` | endpoint market data Binance | Ganti kalau perlu mirror |
| `BINANCE_FUTURES_REST_URL`, `BINANCE_FUTURES_WS_URL` | `https://fapi.binance.com`, `wss://fstream.binance.com/market` | Endpoint perpetual. Stream kline/ticker futures hanya mengalir di jalur `/market` |
| `FOOTPRINT_SYMBOLS` | `SYMBOLS` + versi `.P`-nya | Simbol yang footprint-nya direkam terus. `NONE` = mati |
| `DEPTH_SYMBOLS` | `BTCUSDT,BTCUSDT.P` | Simbol yang order book penuhnya direkam server untuk DOM dan heatmap. `NONE` = mati (semua simbol pakai snapshot browser) |
| `DEPTH_RETENTION_DAYS` | `14` | Umur riwayat heatmap (book per menit, ±5 MB per simbol per hari) |
| `DEPTH_STALE_TTL_HOURS` | `6` | Level jauh yang tidak terkonfirmasi setelah koneksi putus (stale) dibuang setelah sekian jam |
| `FOOTPRINT_BACKFILL_DAYS` | `14` | Hari yang diambil dari arsip Binance saat start (sekali per hari per simbol) |
| `FOOTPRINT_RETENTION_DAYS` | `14` | Umur data per menit (resolusi tick). Bar chart footprint disimpan 180 hari |
| `BINANCE_ARCHIVE_URL` | `https://data.binance.vision` | Sumber arsip aggTrades harian |

## Batasan

- **Satu instance.** Tambah Redis pub/sub saat gateway perlu lebih dari satu instance.
- **Hanya simbol dasar yang disimpan.** Simbol lain diambil langsung dari Binance tiap dibuka
  (dibatasi 60 permintaan, lalu 1/detik).
- **Batas stream.** Satu koneksi Binance: 56 stream dasar + maksimal 900 dinamis.
- **Watchlist, indikator, dan token disimpan per perangkat.** Alert dan daftar perangkat notifikasi
  disimpan di server.
- **Screener hanya statistik 24 jam.** Kolom teknikal (RSI, MA) belum ada.
- **Order flow memakai bar 1m sebagai "print"** (5m di chart 1D), sama seperti `request.security_lower_tf`
  di Pine. Data print dimuat maksimal 40.000 bar, jadi di chart 4H/1D Big Trades hanya muncul di ±60 bar
  terakhir. Absorption tidak memakai print (cukup bar chart beserta volume taker-nya), jadi tidak kena batas ini.
  Alert dari indikator Pine belum di-port.
- **HVN Profile** membangun profil tiap periode dari bar 1m (lebih dekat ke volume-per-harga ATAS) selama
  data 1m mencakup periode itu; periode yang lebih lama memakai bar chart. Histogram tampil di semua periode
  (bisa dimatikan di SET). Timeframe profile harus lebih besar dari timeframe chart, kalau tidak dipakai AUTO.
- **Setting indikator** (INDIKATOR ▾ → SET) berlaku untuk semua simbol dan disimpan per perangkat. Default
  sama dengan script; Large Orders ≥ 1 juta dalam mata uang quote, jadi untuk BTC naikkan (mis. `20M`).
  Pengecualian: `|DELTA|` Absorption 0,1, bukan 0,2. Delta yang ditebak Pine kira-kira dua kali delta asli, jadi
  0,1 pada delta asli menyaring porsi bar yang sama.
- **Footprint hanya untuk `FOOTPRINT_SYMBOLS`.** Sumbernya trade Binance: arsip harian untuk riwayat, stream
  `aggTrade` sejak server jalan, REST untuk menambal celah (restart, putus koneksi; saat start hari ini (UTC) dibangun
  ulang kalau datanya bolong). Arsip hari kemarin
  baru terbit esok paginya (spot ±02:00 UTC, perpetual ±07:30 UTC) dan dicoba tiap jam, jadi hari kemarin bisa
  kosong sementara. Bar pertama setelah server mulai merekam hanya berisi sebagian. Bar tanpa data tampil
  sebagai candle biasa; garis putus-putus `FOOTPRINT ▸` menandai awal data. Bar yang kehilangan trade (lubang
  yang sedang ditambal, atau gagal ditambal dan menunggu arsip) diarsir dengan label `DATA BELUM LENGKAP`, di mode
  footprint dan saat Imbalance Levels aktif (diperbarui tiap menit). Ukuran: BTC ±6 MB per hari di
  database, pair lain jauh lebih kecil. Start pertama mengunduh arsip semua simbol × `FOOTPRINT_BACKFILL_DAYS`
  di latar belakang (BTC perpetual ±1 menit per hari).
- **Imbalance Levels hanya untuk simbol yang footprint-nya direkam**, sejauh data per menit masih disimpan
  (`FOOTPRINT_RETENTION_DAYS`) dan maksimal 1.000 bar per permintaan. Aturan sama dengan DLL (rasio ketat `>`,
  sisi lawan 0 ikut dihitung kecuali ABAIKAN SISI LAWAN 0, filter close, sentuh = low ≤ top / high ≥ bottom),
  kecuali default **TICK PER LEVEL = AUTO** (baris footprint, BTC perpetual 50 tick): DLL memakai 1 tick, yang di
  BTC (tick 0.1) menghasilkan ±100 zona kecil per bar. Isi `1` untuk perilaku DLL persis. Zona bar yang sedang
  berjalan bersifat sementara (diperbarui tiap 10 detik).
- **Alert Imbalance** memakai setting saat alert diaktifkan (aktifkan ulang untuk memakai setting baru), satu per
  simbol + timeframe, maksimal 20. Zona diperbarui tiap menit dari bar yang sudah tutup; sentuhan dicek pada tiap
  quote live, jadi wick di antara dua quote bisa terlewat.
- **Alert Absorption** memakai setting Absorption, Imbalance Levels dan HVN Profile saat alert disimpan (simpan ulang
  untuk memakai setting baru), satu per simbol + timeframe, maksimal 20. Bar dicek 10–15 detik setelah tutup; bar yang
  tutup saat server mati tidak dikirim. Status zona (sudah ada, sudah tersentuh) dibaca pada resolusi timeframe zona:
  zona 1D yang tersentuh pagi ini masih dihitung terbuka sampai bar 1D itu tutup. HVN memakai print 1m (5m di 1D)
  untuk 300 bar zona terakhir, maksimal 40.000, sama dengan chart.
- **Gambar tersinkron hanya setelah `LOGIN`.** Tanpa token, gambar disimpan di browser ini saja dan diunggah
  saat login berikutnya. Perangkat lain menerima perubahan dalam ±30 detik (atau saat tab dibuka lagi). Gambar
  yang sama diubah di dua perangkat: yang tersinkron terakhir menang. Undo/redo hanya selama halaman terbuka. Alat v1 belum termasuk brush, pitchfork, Gann, pola, dan Elliott.
  Belum ada juga menu klik kanan, pilih banyak gambar, copy-paste, ukur cepat `Shift`+klik, mode gambar berulang,
  dan tab Visibility per timeframe.
- **DOM penuh hanya untuk `DEPTH_SYMBOLS`, dan butuh waktu.** Server baru tahu level jauh setelah level itu
  berubah sejak mulai belajar. Book disimpan ke database tiap 5 menit dan saat server berhenti, lalu dimuat lagi
  saat start (kalau umurnya di bawah `DEPTH_STALE_TTL_HOURS`). Setelah restart atau koneksi ke Binance putus,
  level di luar snapshot baru ditandai stale (digambar redup) sampai berubah lagi; yang tidak berubah dibuang
  setelah `DEPTH_STALE_TTL_HOURS`, jadi tembok jauh yang diam lama bisa hilang setelah putus. Heatmap belum
  membedakan bagian stale. Binance memutus stream tiap 24 jam. Simbol lain hanya sejauh
  snapshot (BTC spot ±$1.800, perp ±$70 per sisi): di luar itu stream cuma melaporkan level yang berubah, jadi
  bagian itu tidak digambar, dan harga keluar rentang memicu snapshot baru. Tidak ada data per order (MBO),
  jumlah order, atau riwayat DOM. Saat sinkron ulang, kolom menulis `SINKRON…`.
- **Riwayat heatmap hanya untuk `DEPTH_SYMBOLS`, sejak server merekam.** Binance tidak menyimpan riwayat order
  book, jadi riwayat mulai saat server pertama merekam dan dibatasi `DEPTH_RETENTION_DAYS`. Kolom riwayat = book
  saat candle tutup: tembok yang muncul lalu hilang di tengah candle hanya terlihat live (per detik), tidak di
  riwayat. Bagian candle yang sedang berjalan sebelum halaman dibuka kosong. Saat server resync atau mati, kolom
  menit itu tidak ada (lubang). Simbol lain: heatmap mulai kosong saat indikator dinyalakan, simbol diganti, atau
  filter diubah, dan hilang saat halaman di-reload. Rentang harganya sama dengan DOM (book server untuk
  `DEPTH_SYMBOLS`, selain itu snapshot). Saat sinkron ulang atau tab di latar belakang, heatmap berlubang (tidak
  diisi tebakan).
  Riwayat dibatasi ±3 juta level; yang tertua dibuang dulu.
- **Belum ada compare, multi-chart, dan Pine.**
- **Celah panjang.** Kalau app mati lebih dari ±20.000 bar, hanya 1.000 bar terbaru yang diisi ulang.

## Lisensi dan data

- Lightweight Charts berlisensi Apache-2.0 dan **wajib atribusi TradingView** (logo di chart dan link
  di footer jangan dihapus).
- Data dari endpoint publik Binance. Baca syarat penggunaan API Binance sebelum dipakai untuk publik.
- Kode ini tidak memakai kode, aset, maupun data milik TradingView.
- Ikon dibuat oleh `app/scripts/make-icons.mjs`.
