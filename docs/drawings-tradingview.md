# Tools gambar: perilaku TradingView vs app ini (2026-12-03)

Sumber: uji langsung di demo resmi TradingView Advanced Charts (charting-library.tradingview-widget.com, mesin
gambar yang sama dengan tradingview.com; situs utama minta login untuk menggambar). Titik dibaca lewat API widget
(`getShapeById().getPoints()`), mouse lewat klik asli dan event sintetis (Shift/Ctrl terkontrol). Chart AAPL 1h.

## Yang diamati di TradingView

| # | Perilaku | Hasil uji |
|---|---|---|
| 1 | Titik dipasang saat **mouse ditekan** (mousedown), bukan saat dilepas | Titik 2 tercatat saat tombol turun; geser setelahnya tidak mengubahnya |
| 2 | Selama tool aktif, drag **tidak menggeser chart**; lepas tombol tidak menyelesaikan garis | Tekan-geser-lepas: titik 1 di posisi tekan, garis tetap mengikuti mouse sampai klik berikutnya |
| 3 | Waktu titik menempel ke **tengah bar**; harga mengikuti mouse (tidak dibulatkan; tampil dibulatkan tick) | x 330 → 333 (tengah bar), harga 352.54998… |
| 4 | Selesai menggambar: kembali ke kursor, gambar langsung terpilih | `selectedLineTool()` = cursor |
| 5 | Saat menggambar/terpilih: **label harga tiap titik di sumbu harga** dan label waktu di sumbu waktu | Label biru 352.55 / 357.63, rentang waktu disorot |
| 6 | **Shift** saat memasang titik atau menggeser titik: sudut 0°/45°/90°; x tetap di tengah bar, y dihitung ulang agar 45° pas | dx 150 dy −146 → dy −150; sudut 13° → horizontal; 85° → vertikal (bar sama) |
| 7 | **Shift** saat menggeser badan gambar: gerak dikunci ke sumbu dominan (horizontal atau vertikal) | (+40, −12) → harga tetap; (+12, −40) → waktu tetap |
| 8 | **Ctrl** membalik magnet: magnet mati → magnet kuat sementara; magnet nyala → mati sementara | Ctrl tanpa magnet, 200 px dari high → tepat di high |
| 9 | Magnet **lemah**: menempel ke O/H/L/C bar di bawah kursor bila ≤ ±50 px; **kuat**: selalu ke O/H/L/C terdekat | lemah 48 px menempel, 50 px tidak; kuat 200 px tetap menempel |
| 10 | **Ctrl + drag** badan gambar = **clone** (aslinya tetap) | 2 gambar setelah drag |
| 11 | Hover gambar menampilkan titik-titiknya; titik gambar yang belum terpilih bisa langsung di-drag | Drag ujung garis tak terpilih: terpilih + titik pindah |
| 12 | **Dobel klik** gambar: dialog setting (Style, Text, Coordinates, Visibility; posisi: Inputs) | Coordinates = harga + bar per titik, bisa diketik |
| 13 | Panah kiri/kanan geser gambar terpilih 1 bar, atas/bawah 1 tick; Delete menghapus | 10-26T18:30 → 19:30; +0.01 |
| 14 | Klik kanan: menu Visual order, Visibility, Clone (Ctrl+Drag), Copy, Lock, Hide, Remove, Settings | — |
| 15 | Shift + klik dengan kursor biasa = ukur cepat (harga, %, bar, volume) | — |
| 16 | Parallel channel: titik 3 disimpan di waktu titik 1 dengan harga + offset | sama dengan app ini |
| 17 | Long/short: 1 klik; harga entry dibulatkan tick; target/stop diatur di tab Inputs (tick/harga) | — |

## Yang dibuat sama di app ini

Nomor 1–13. Bedanya disengaja:

- Harga titik tetap dibulatkan ke tick saat disimpan (TradingView menyimpan harga mentah lalu menampilkan
  bulatannya). Hasil di layar sama.
- Dialog setting: Style (warna, tebal, garis), Teks (tool teks) dan Koordinat (harga + waktu per titik). Koordinat
  memakai waktu, bukan nomor bar, karena gambar di app ini menempel ke waktu dan tampil di semua timeframe. Tab
  Visibility tidak dibuat.
- Layar sentuh tidak berubah: ketuk untuk memasang titik, geser tetap menggeser chart.

Belum dibuat: nomor 14 (menu klik kanan), 15 (ukur cepat Shift+klik), mode "keep drawing", multi-select, copy-paste,
dan ~75 tool TradingView lain (pitchfork, Gann, pola, Elliott, brush, dll.).
