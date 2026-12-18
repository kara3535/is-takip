# İş Defteri — Kişisel Asistan

Telefon ve web tarayıcısında kullanılabilen, tek kullanıcılı iş takip PWA’sı. Uygulama `https://kara3535.github.io/is-takip/is-defteri/` adresinde GitHub Pages üzerinden yayımlanır. Depodaki mevcut Pages workflow’u `main` dalına gönderilen değişiklikleri otomatik dağıtır.

## Supabase bağlantısı

`runtime-config.js`, tarayıcıya veritabanı URL’sini ve Supabase **publishable** anahtarını verir. Publishable anahtar web sayfasında görünür olacak şekilde tasarlanmıştır; `service_role` veya `sb_secret_` anahtarını burada kullanmayın. Uygulama verileri Supabase Auth oturumu ve kullanıcı bazlı RLS kurallarıyla korunur. JPEG, PNG ve WebP fotoğrafları kaydetmeden önce WebP biçimine sıkıştırılır; diğer dosyalar değişmeden kalır.

Supabase Dashboard → Authentication → URL Configuration bölümünde Site URL olarak `https://kara3535.github.io/is-takip/is-defteri/` adresini; Redirect URLs listesine de aynı adresi ekleyin. Yerel geliştirme için `http://localhost:4173/**` adresini de ekleyebilirsiniz. Supabase şeması bu klasördeki `supabase/schema.sql` dosyasında bulunur.

İlk açılışta kendi hesabını oluşturup e-posta doğrulaması açıksa gelen bağlantıyı onayla; sonra uygulamaya giriş yap. Telefon tarayıcısında sayfayı açıp ana ekrana ekleyerek uygulama gibi kullanabilirsin. Akşam raporu varsayılan olarak 20.00’dedir; daha önce 19.00 olarak kaydedilmiş varsayılan da 20.00’a taşınır.

## Yerelde çalıştırma

Node.js 20+ kurulu iken klasörde `npm start` çalıştır, sonra `http://localhost:4173` adresini aç. Sunucu Supabase ayarlarını yerel `.env` dosyasından veya ortam değişkenlerinden okur; `.env` dosyasını GitHub’a yükleme.

Raporlar bölümünden seçili tarih ve sabah/akşam raporu biçimlendirilmiş, birden çok sayfalı Excel XML çalışma kitabı olarak indirilebilir ve Excel’de açılabilir. Çalışma kitabında özet, görevler, günlük notlar ve grafik/tablo hazırlığı için karşılaştırma verileri sayfaları bulunur. Görev formundaki karşılaştırma verisi alanına başlık satırı ve altına satırları noktalı virgül, virgül veya Tab ile ayırarak girilebilir.

Uygulama kapalıyken sabah/akşam raporu gönderen push bildirimleri henüz bağlı değildir.
