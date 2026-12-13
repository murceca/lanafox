import { getTranslations } from "next-intl/server";
import { href, type Locale } from "../content/site";
import {
  getImageDimensions,
  optimizedImageSrcSet,
  type LocalImagePath,
} from "../lib/local-images";
import { HeroCarousel } from "./HeroCarousel";
import styles from "./HomePageContent.module.css";

export async function HomePageContent({ locale }: { locale: Locale }) {
  const t = await getTranslations({ locale, namespace: "Home" });
  const [svetaW, svetaH] = getImageDimensions("/images/photo-of-sveta.jpg");
  const [marynaW, marynaH] = getImageDimensions(
    "/images/photos/testimonials/maryna.jpg",
  );

  const serviceItems: {
    label: string;
    src: LocalImagePath;
    baseName: string;
    widths: readonly number[];
  }[] = [
    {
      label: t("services.portrait"),
      src: "/images/photos/services/portrait-photo.jpg",
      baseName: "service-portrait",
      widths: [360],
    },
    {
      label: t("services.landscape"),
      src: "/images/photos/services/landscape-photo.jpg",
      baseName: "service-landscape",
      widths: [480],
    },
    {
      label: t("services.product"),
      src: "/images/photos/services/product-photo.jpg",
      baseName: "service-product",
      widths: [480],
    },
    {
      label: t("services.event"),
      src: "/images/photos/services/event-photo.jpg",
      baseName: "service-event",
      widths: [480],
    },
    {
      label: t("services.wedding"),
      src: "/images/photos/services/wedding-photo.jpg",
      baseName: "service-wedding",
      widths: [480],
    },
    {
      label: t("services.lifestyle"),
      src: "/images/photos/services/lifestyle-photo.jpg",
      baseName: "service-lifestyle",
      widths: [480],
    },
    {
      label: t("services.fashion"),
      src: "/images/photos/services/fashion-photo.jpg",
      baseName: "service-fashion",
      widths: [480],
    },
    {
      label: t("services.editing"),
      src: "/images/photos/services/editing-photo.jpg",
      baseName: "service-editing",
      widths: [480],
    },
  ];

  return (
    <div className={styles.pageContainer}>
      <HeroCarousel />

      <div className={styles.contentSection}>
        <section id="block-about" className={styles.aboutCard}>
          <div className={styles.aboutGrid}>
            <div>
              <h1 className={styles.aboutHeading}>{t("aboutHeading")}</h1>
              <div className={styles.prose}>
                <p>{t("bioP1")}</p>
                <p>{t("bioP2")}</p>
                <p>
                  {t.rich("bioP3", {
                    contact: (chunks) => (
                      <a
                        className={styles.inlineLink}
                        href={href(locale, "contact")}
                      >
                        {chunks}
                      </a>
                    ),
                  })}
                </p>
                <p>
                  {t.rich("bioP4", {
                    portfolio: (chunks) => (
                      <a
                        className={styles.inlineLink}
                        href={href(locale, "portfolio")}
                      >
                        {chunks}
                      </a>
                    ),
                  })}
                </p>
              </div>
              <hr className={styles.divider} />
              <div className={styles.signature}>
                — {t("footerText")} <cite>{t("footerName")}</cite>
              </div>
            </div>

            <div className={styles.portraitFrame}>
              <picture>
                <source
                  type="image/avif"
                  srcSet={optimizedImageSrcSet(
                    "photo-of-sveta",
                    [320, 440],
                    "avif",
                  )}
                  sizes="(max-width: 991px) 320px, 440px"
                />
                <source
                  type="image/webp"
                  srcSet={optimizedImageSrcSet(
                    "photo-of-sveta",
                    [320, 440],
                    "webp",
                  )}
                  sizes="(max-width: 991px) 320px, 440px"
                />
                <img
                  className={styles.portraitImg}
                  src="/images/photo-of-sveta.jpg"
                  alt={t("aboutPhotoAlt")}
                  width={svetaW}
                  height={svetaH}
                  loading="lazy"
                  decoding="async"
                />
              </picture>
            </div>
          </div>
        </section>

        <section aria-labelledby="services-heading">
          <h2 id="services-heading" className={styles.sectionHeading}>
            {t("servicesHeading")}
          </h2>
          <ul className={styles.servicesGrid}>
            {serviceItems.map((service) => {
              const [w, h] = getImageDimensions(service.src);
              return (
                <li key={service.baseName} className={styles.serviceTile}>
                  <picture>
                    <source
                      type="image/avif"
                      srcSet={optimizedImageSrcSet(
                        service.baseName,
                        service.widths,
                        "avif",
                      )}
                      sizes="(max-width: 575px) 100vw, (max-width: 991px) 50vw, 25vw"
                    />
                    <source
                      type="image/webp"
                      srcSet={optimizedImageSrcSet(
                        service.baseName,
                        service.widths,
                        "webp",
                      )}
                      sizes="(max-width: 575px) 100vw, (max-width: 991px) 50vw, 25vw"
                    />
                    <img
                      className={styles.serviceBg}
                      src={service.src}
                      alt=""
                      aria-hidden="true"
                      width={w}
                      height={h}
                      loading="lazy"
                      decoding="async"
                    />
                  </picture>
                  <span className={styles.serviceScrim} aria-hidden="true" />
                  <span className={styles.serviceLabel}>{service.label}</span>
                </li>
              );
            })}
          </ul>
        </section>

        <section aria-labelledby="testimonials-heading">
          <h2 id="testimonials-heading" className={styles.sectionHeading}>
            {t("testimonialsHeading")}
          </h2>
          <div className={styles.testimonialCard}>
            <h3 className={styles.testimonialTitle}>
              {t("testimonial1Title")}
            </h3>
            <div className={styles.testimonialGrid}>
              <div className={styles.portraitFrame}>
                <picture>
                  <source
                    type="image/avif"
                    srcSet={optimizedImageSrcSet(
                      "testimonial-maryna",
                      [440, 768],
                      "avif",
                    )}
                    sizes="(max-width: 991px) 100vw, 440px"
                  />
                  <source
                    type="image/webp"
                    srcSet={optimizedImageSrcSet(
                      "testimonial-maryna",
                      [440, 768],
                      "webp",
                    )}
                    sizes="(max-width: 991px) 100vw, 440px"
                  />
                  <img
                    className={styles.testimonialImg}
                    src="/images/photos/testimonials/maryna.jpg"
                    alt={t("testimonial1PhotoAlt")}
                    width={marynaW}
                    height={marynaH}
                    loading="lazy"
                    decoding="async"
                  />
                </picture>
              </div>

              <div>
                <div className={styles.prose}>
                  <p>{t("testimonial1P1")}</p>
                  <p>{t("testimonial1P2")}</p>
                  <p>{t("testimonial1P3")}</p>
                  <p>{t("testimonial1Footer")}</p>
                </div>
                <hr className={styles.divider} />
                <div className={styles.signature}>
                  — <cite>{t("testimonial1Name")}</cite>
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
