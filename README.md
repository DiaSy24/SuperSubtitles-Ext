# SuperSubtitles Web (Pro)

YouTube, Prime Video ve genel HTML5 video platformlarında yabancı dil öğrenimini hızlandıran, **bağlama duyarlı yapay zekâ çevirisi** ve **otomatik AI Türkçe altyazı üretimi** destekli açık kaynaklı **Chrome Manifest V3** tarayıcı eklentisi.

## Özellikler

- **Otomatik Altyazı Yakalama:**
  - YouTube için MAIN-world köprüsü (`youtube-bridge.js`), `webRequest` ve `fetch`/`XHR` dinleyicileri ile JSON3, XML ve VTT/SRT altyazı parçalarını otomatik tespit eder.
  - Prime Video canlı altyazı katmanını ve genel HTML5 `<track>` / `.vtt` / `.srt` kaynaklarını destekler.
  - Bilgisayardan dosya seçerek veya eklenti penceresine **sürükle-bırak** yaparak harici `.srt` / `.vtt` dosyaları yüklenebilir.
- **Etkileşimli Kelime & Cümle Çevirisi:**
  - Altyazıdaki herhangi bir kelimenin **üzerine gelindiğinde** anlık Türkçe karşılığını gösterir.
  - Kelimeye **tıklandığında** tüm cümlenin bağlama uygun çevirisini video üst bandında görüntüler.
- **Çift Motorlu Çeviri & AI Türkçe Altyazı:**
  - **Gemini API (Ana Motor):** Kullanıcının kendi [Google AI Studio](https://aistudio.google.com/apikey) anahtarıyla önceki/sonraki satır bağlamını kullanarak doğal cümle ve bağlamsal kelime çevirisi yapar.
  - **Altyazısız YouTube Videoları İçin AI Altyazı:** Oynatma konumunun önünde pencere pencere ilerleyerek Gemini üzerinden zaman damgalı Türkçe altyazı üretir ve yerel önbellekte saklar.
  - **Google Çeviri (Yedek Motor):** Gemini anahtarı girilmediğinde veya kota sınırına ulaşıldığında anlık çeviri için devreye girer.
- **Görünüm ve Zamanlama Kontrolleri:**
  - Milisaniye hassasiyetinde altyazı gecikme ayarı (`±100ms`, `±500ms`), yazı boyutu (`vw`) ve dikey konum özelleştirmesi.
  - YouTube reklamları sırasında eklenti katmanını otomatik gizleyip reklam bitiminde geri yükler.

## Kurulum (Chrome / Edge / Brave)

1. Bu depoyu klonlayın veya ZIP olarak indirip bir klasöre çıkarın:
   ```bash
   git clone https://github.com/DiaSy24/SuperSubtitles-Ext.git
   ```
2. Tarayıcınızda `chrome://extensions` (Edge için `edge://extensions`) adresini açın.
3. Sağ üstten **Geliştirici modu (Developer mode)** seçeneğini etkinleştirin.
4. **Paketlenmemiş öğe yükle (Load unpacked)** düğmesine tıklayıp proje klasörünü seçin.
5. (İsteğe bağlı) Eklenti penceresinden kendi Gemini API anahtarınızı girerek bağlama duyarlı AI çeviri ve AI Türkçe altyazı özelliklerini etkinleştirin.

## Gizlilik ve Kullanım Notu

- Gemini API anahtarınız, özel API uç noktanız ve altyazı önbelleğiniz **yalnızca kendi tarayıcınızın yerel depolamasında (`chrome.storage.local`)** tutulur; üçüncü parti sunuculara gönderilmez.
- Bu eklenti **kişisel yabancı dil öğrenimi ve eğitim amaçlıdır**; video/ses dosyası indirme, DRM aşma veya reklam engelleme işlevi içermez.
- Yedek çeviri seçeneği, hafif tarayıcı içi çeviri için halka açık `translate.googleapis.com` uç noktasını kullanır; yoğun veya ticari kullanım için resmi Gemini API veya Google Cloud Translation API önerilir.

## Lisans

Bu proje [MIT Lisansı](./LICENSE) ile lisanslanmıştır.
