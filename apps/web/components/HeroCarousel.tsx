"use client";

import { useEffect, useState } from "react";
import ReactDOM from "react-dom";
import { useTranslations } from "next-intl";
import {
  getImageDimensions,
  optimizedImageSrcSet,
  type LocalImagePath,
} from "../lib/local-images";
import styles from "./HeroCarousel.module.css";

interface SlideItem {
  src: LocalImagePath;
  baseName: string;
  alt: string;
}

export function HeroCarousel() {
  const t = useTranslations("Carousel");
  const slides: SlideItem[] = [
    {
      src: "/images/carousel-images/pic2.jpeg",
      baseName: "carousel-pic2",
      alt: t("alt1"),
    },
    {
      src: "/images/carousel-images/pic3.jpeg",
      baseName: "carousel-pic3",
      alt: t("alt2"),
    },
    {
      src: "/images/carousel-images/pic1.jpeg",
      baseName: "carousel-pic1",
      alt: t("alt3"),
    },
  ];

  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [loadedAll, setLoadedAll] = useState(false);
  const [manualSlideAnnouncement, setManualSlideAnnouncement] = useState("");

  ReactDOM.preload(slides[0]!.src, {
    as: "image",
    imageSrcSet: optimizedImageSrcSet(
      slides[0]!.baseName,
      [640, 1080, 1600],
      "avif",
    ),
    imageSizes: "100vw",
    type: "image/avif",
    fetchPriority: "high",
  });

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (mq.matches) {
      setPaused(true);
    }
    const listener = (e: MediaQueryListEvent) => {
      if (e.matches) setPaused(true);
    };
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, []);

  useEffect(() => {
    if (paused) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const preloadTimer = window.setTimeout(() => {
      setLoadedAll(true);
    }, 2500);
    const id = window.setInterval(() => {
      setLoadedAll(true);
      setIndex((prev) => (prev + 1) % slides.length);
    }, 6000);
    return () => {
      window.clearTimeout(preloadTimer);
      window.clearInterval(id);
    };
  }, [paused, slides.length]);

  const announceSlide = (nextIdx: number) => {
    const slide = slides[nextIdx];
    const prefix = t("slideOf", {
      current: nextIdx + 1,
      total: slides.length,
    });
    setManualSlideAnnouncement(slide ? `${prefix}: ${slide.alt}` : prefix);
  };

  const goPrev = () => {
    setLoadedAll(true);
    const nextIdx = (index - 1 + slides.length) % slides.length;
    setIndex(nextIdx);
    announceSlide(nextIdx);
  };
  const goNext = () => {
    setLoadedAll(true);
    const nextIdx = (index + 1) % slides.length;
    setIndex(nextIdx);
    announceSlide(nextIdx);
  };

  const carouselLabel = t("label");
  const pauseLabel = paused ? t("play") : t("pause");

  return (
    <section
      className={styles.carousel}
      aria-roledescription="carousel"
      aria-label={carouselLabel}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setPaused(true);
          goPrev();
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          setPaused(true);
          goNext();
        }
      }}
    >
      <div className={styles.viewport}>
        {slides.map((slide, i) => {
          const [w, h] = getImageDimensions(slide.src);
          const active = i === index;
          const shouldLoad = i === 0 || active || loadedAll;
          return (
            <figure
              key={slide.src}
              className={`${styles.slide} ${active ? styles.slideActive : ""}`}
              aria-roledescription="slide"
              aria-label={t("slideOf", {
                current: i + 1,
                total: slides.length,
              })}
              aria-hidden={!active}
            >
              <picture>
                <source
                  type="image/avif"
                  srcSet={
                    shouldLoad
                      ? optimizedImageSrcSet(
                          slide.baseName,
                          [640, 1080, 1600],
                          "avif",
                        )
                      : undefined
                  }
                  sizes={shouldLoad ? "100vw" : undefined}
                />
                <source
                  type="image/webp"
                  srcSet={
                    shouldLoad
                      ? optimizedImageSrcSet(
                          slide.baseName,
                          [640, 1080, 1600],
                          "webp",
                        )
                      : undefined
                  }
                  sizes={shouldLoad ? "100vw" : undefined}
                />
                <img
                  className={styles.image}
                  src={shouldLoad ? slide.src : undefined}
                  alt={slide.alt}
                  width={w}
                  height={h}
                  loading={i === 0 ? "eager" : "lazy"}
                  fetchPriority={i === 0 ? "high" : "auto"}
                  decoding={i === 0 ? "sync" : "async"}
                />
              </picture>
            </figure>
          );
        })}
      </div>

      <div className="srOnly" aria-live="polite" aria-atomic="true">
        {manualSlideAnnouncement}
      </div>

      <div className={styles.controlsBar}>
        <button
          type="button"
          className={styles.controlBtn}
          aria-label={t("previous")}
          onClick={() => {
            setPaused(true);
            goPrev();
          }}
        >
          <span aria-hidden="true">‹</span>
        </button>

        <div className={styles.dots}>
          {slides.map((slide, i) => (
            <button
              key={slide.baseName}
              type="button"
              className={`${styles.dot} ${i === index ? styles.dotActive : ""}`}
              aria-label={t("slide", { number: i + 1 })}
              aria-current={i === index ? "true" : undefined}
              onClick={() => {
                setPaused(true);
                setLoadedAll(true);
                setIndex(i);
                announceSlide(i);
              }}
            />
          ))}
        </div>

        <button
          type="button"
          className={styles.controlBtn}
          aria-label={t("next")}
          onClick={() => {
            setPaused(true);
            goNext();
          }}
        >
          <span aria-hidden="true">›</span>
        </button>

        <button
          type="button"
          className={styles.controlBtn}
          aria-label={pauseLabel}
          aria-pressed={paused}
          onClick={() => setPaused((p) => !p)}
        >
          <span aria-hidden="true">{paused ? "▶" : "❚❚"}</span>
        </button>
      </div>
    </section>
  );
}

