"use client";

import { useState, useEffect, useRef, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import { motion, AnimatePresence } from "motion/react";
import { MediaItem } from "@/types/tmdb";
import { getTMDBImageUrl } from "@/lib/tmdb/client";
import { formatScore, formatYear } from "@/lib/utils";
import AddToListButton from "@/components/media/AddToListButton";
import { Play, Info, Star, Volume2, VolumeX } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { setupHeroParallax } from "@/lib/animations/gsapUtils";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import { recordMovieStarted } from "@/lib/utils/continueWatching";
import gsap from "gsap";

// Auto-rotation interval duration in milliseconds (configurable)
const SLIDE_INTERVAL = 4000;

export interface FeaturedMovie {
  id: number;
  title: string;
  description: string;
  rating: string;
  year: string;
  quality: string;
  ageRating: string;
  backdrop: string;
  thumbnail: string;
  logo_path?: string | null;
  mediaType?: "movie" | "tv";
  rawMedia?: MediaItem;
}

// Default curated featured movies aligned with live TMDB sync headliners (All New 2026 Releases)
const DEFAULT_FEATURED_SLIDES: FeaturedMovie[] = [
  {
    id: 969681,
    title: "Spider-Man: Brand New Day",
    description:
      "Fighting crime full-time as Spider-Man in a world that doesn't remember him—and the pressure of seeing his old friends move on without him—sparks a change in Peter Parker he may not have the power to control. In theaters and streaming now in 4K UHD.",
    rating: "8.5",
    year: "2026",
    quality: "4K UHD",
    ageRating: "PG-13",
    backdrop: "https://image.tmdb.org/t/p/original/4tjxYg2AbOzzG9G1YuiT2NzYhlH.jpg",
    thumbnail: "https://image.tmdb.org/t/p/w300/4tjxYg2AbOzzG9G1YuiT2NzYhlH.jpg",
    logo_path: "/dGMb0iSnNp7UMAHkKX63Kh6AJvy.png",
    mediaType: "movie",
  },
  {
    id: 791523,
    title: "Wildwood",
    description:
      "Prue and her classmate Curtis are drawn into a magical forest filled with enchanted creatures, loyal allies, and formidable adversaries as they embark on a desperate quest to rescue Prue's abducted brother.",
    rating: "8.5",
    year: "2026",
    quality: "4K UHD",
    ageRating: "PG-13",
    backdrop: "https://image.tmdb.org/t/p/original/sl5NJ1vtyhP9Vr88bB4blULsJYp.jpg",
    thumbnail: "https://image.tmdb.org/t/p/w300/sl5NJ1vtyhP9Vr88bB4blULsJYp.jpg",
    logo_path: "/g9MoyXHtNgaR1UC2MoztL80iZl3.png",
    mediaType: "movie",
  },
  {
    id: 1381071,
    title: "Godzilla Minus Zero",
    description:
      "War reduced Japan to zero, and Godzilla plunged it into minus. Just as humanity managed to cling to a hard-won peace, a terrifying new threat strikes with catastrophic nuclear fury. There is no third time.",
    rating: "8.5",
    year: "2026",
    quality: "4K UHD",
    ageRating: "PG-13",
    backdrop: "https://image.tmdb.org/t/p/original/oqrYIDH4tvfEzPe1yqT4jzmAWHQ.jpg",
    thumbnail: "https://image.tmdb.org/t/p/w300/oqrYIDH4tvfEzPe1yqT4jzmAWHQ.jpg",
    logo_path: "/yMJjqWcW5PSpXsj535EsuLp5BWd.png",
    mediaType: "movie",
  },
  {
    id: 1423191,
    title: "Resident Evil",
    description:
      "Medical courier Bryan unwittingly finds himself fighting for survival against bio-engineered horrors as one fateful, terrifying night collapses around him in utter chaos.",
    rating: "7.5",
    year: "2026",
    quality: "4K UHD",
    ageRating: "PG-13",
    backdrop: "https://image.tmdb.org/t/p/original/3icyRAqgakNcQn6aDVz9libFmBA.jpg",
    thumbnail: "https://image.tmdb.org/t/p/w300/3icyRAqgakNcQn6aDVz9libFmBA.jpg",
    logo_path: "/vMIJP6pOvzh6vZQ8SNSM4q4LlVA.png",
    mediaType: "movie",
  },
  {
    id: 1596275,
    title: "Drive - The Pretenders",
    description:
      "A young mechanic fakes an engagement with racing's most scandalous superstar. But behind the high-octane asphalt adrenaline, the dangerous lie threatens to destroy everything.",
    rating: "7.8",
    year: "2026",
    quality: "4K UHD",
    ageRating: "PG-13",
    backdrop: "https://image.tmdb.org/t/p/original/hbz4aeVsjnKb2HRoFbbr46Egh8y.jpg",
    thumbnail: "https://image.tmdb.org/t/p/w300/hbz4aeVsjnKb2HRoFbbr46Egh8y.jpg",
    logo_path: "/vIY7hkuhytQv8EgbeUvxjdUgVFL.png",
    mediaType: "movie",
  },
  {
    id: 1657630,
    title: "The Awakening",
    description:
      "An elite military reconnaissance unit in the deep South American jungle encounters a deadly supernatural entity guarding an ancient domain that continues to claim anyone who enters.",
    rating: "6.4",
    year: "2026",
    quality: "4K UHD",
    ageRating: "PG-13",
    backdrop: "https://image.tmdb.org/t/p/original/4pYKqctQvvdyhuGjiK4szH9jEv9.jpg",
    thumbnail: "https://image.tmdb.org/t/p/w300/4pYKqctQvvdyhuGjiK4szH9jEv9.jpg",
    logo_path: "/44wM7hBLMvRD2M2FzmBSRsTPdVQ.png",
    mediaType: "movie",
  },
  {
    id: 1101412,
    title: "Fall 2: Deadpoint",
    description:
      "On a perilous climb across Thailand's Mount Kwan, two climbers become trapped thousands of feet above the ground, where vertigo-inducing heights turn every breath into a fight for survival.",
    rating: "7.3",
    year: "2026",
    quality: "4K UHD",
    ageRating: "PG-13",
    backdrop: "https://image.tmdb.org/t/p/original/nGau0KBOaRILSK5MqFcuTfv7GMl.jpg",
    thumbnail: "https://image.tmdb.org/t/p/w300/nGau0KBOaRILSK5MqFcuTfv7GMl.jpg",
    logo_path: "/zh2WOCt6cXbBuSFrmdUT1vvM9K1.png",
    mediaType: "movie",
  },
  {
    id: 1294189,
    title: "The Mongoose",
    description:
      "A falsely accused war hero with nothing left to lose leads law enforcement on an epic televised cross-country car chase, backed by a fascinated public rooting for his escape.",
    rating: "7.7",
    year: "2026",
    quality: "4K UHD",
    ageRating: "PG-13",
    backdrop: "https://image.tmdb.org/t/p/original/iRIhPqqoUHiFBxn8oYf3gCQnaKk.jpg",
    thumbnail: "https://image.tmdb.org/t/p/w300/iRIhPqqoUHiFBxn8oYf3gCQnaKk.jpg",
    logo_path: "/qpZRdwryEhQ9XsRuS8PgZVuEF1V.png",
    mediaType: "movie",
  },
];

interface HeroBannerProps {
  featuredItems?: MediaItem[];
  onOpenModal?: (media: MediaItem) => void;
}

export default function HeroBanner({
  featuredItems,
  onOpenModal,
}: HeroBannerProps) {
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPaused, setIsPaused] = useState(false);
  const [isMuted, setIsMuted] = useState(true);
  const prefersReducedMotion = useReducedMotion();

  const containerRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);

  // Map incoming featuredItems into standard FeaturedMovie object shape, or fallback to default slides
  const slides: FeaturedMovie[] = useMemo(() => {
    if (featuredItems && featuredItems.length > 0) {
      return featuredItems.slice(0, 8).map((item) => ({
        id: item.id,
        title: item.title || item.name || "Featured Title",
        description: item.overview || "",
        rating: formatScore(item.vote_average),
        year: formatYear(item.release_date || item.first_air_date),
        quality: item.quality_badge || "4K UHD",
        ageRating: item.age_rating || "PG-13",
        backdrop: getTMDBImageUrl(item.backdrop_path || item.poster_path, "original"),
        thumbnail: getTMDBImageUrl(item.backdrop_path || item.poster_path, "w300"),
        logo_path: item.logo_path || null,
        mediaType: (item.media_type || "movie") as "movie" | "tv",
        rawMedia: item,
      }));
    }
    return DEFAULT_FEATURED_SLIDES;
  }, [featuredItems]);

  const currentSlide = slides[currentIndex] || slides[0];

  // Raw MediaItem for AddToList and modal integration
  const activeRawMedia: MediaItem = useMemo(() => {
    if (currentSlide.rawMedia) return currentSlide.rawMedia;
    return {
      id: currentSlide.id,
      title: currentSlide.title,
      overview: currentSlide.description,
      backdrop_path: currentSlide.backdrop,
      poster_path: currentSlide.thumbnail,
      logo_path: currentSlide.logo_path,
      media_type: currentSlide.mediaType || "movie",
      vote_average: parseFloat(currentSlide.rating) || 7.0,
      vote_count: 1000,
      popularity: 1000,
      genre_ids: [28, 12],
      release_date: `${currentSlide.year}-01-01`,
      quality_badge: (currentSlide.quality as "4K UHD" | "HDR" | "HD") || "4K UHD",
      age_rating: currentSlide.ageRating,
    };
  }, [currentSlide]);

  // Requirement 1, 4, 5, 7, 8: Auto-rotation every SLIDE_INTERVAL ms with pause-on-hover & timer reset on manual click
  useEffect(() => {
    if (isPaused || slides.length <= 1) return;

    const id = setInterval(() => {
      // Pause auto-rotation when user has a modal open or page is hidden
      if (typeof document !== "undefined" && (document.hidden || document.body.style.overflow === "hidden")) {
        return;
      }
      setCurrentIndex((prev) => (prev + 1) % slides.length);
    }, SLIDE_INTERVAL);

    return () => clearInterval(id);
  }, [currentIndex, isPaused, slides.length]);

  // Requirement 9: Preload the next slide's background image to prevent flicker
  useEffect(() => {
    if (slides.length <= 1 || typeof window === "undefined") return;
    const nextIndex = (currentIndex + 1) % slides.length;
    const nextBackdrop = slides[nextIndex]?.backdrop;
    if (nextBackdrop) {
      const img = new window.Image();
      img.src = nextBackdrop;
    }
  }, [currentIndex, slides]);

  // Initial Hero Parallax setup on mount
  useEffect(() => {
    if (prefersReducedMotion) return;

    const ctx = gsap.context(() => {
      setupHeroParallax(backdropRef.current, containerRef.current);
    }, containerRef);

    return () => ctx.revert();
  }, [prefersReducedMotion]);

  // Manual thumbnail click handler (switches immediately and resets the timer via currentIndex dependency)
  const handleSelectSlide = (idx: number) => {
    setCurrentIndex(idx);
  };

  if (!currentSlide) return null;

  return (
    <div
      ref={containerRef}
      onMouseEnter={() => setIsPaused(true)}
      onMouseLeave={() => setIsPaused(false)}
      className="relative w-full h-[80vh] min-h-[580px] max-h-[850px] overflow-hidden flex items-end select-none"
    >
      {/* Cinematic Hero Backdrop with smooth crossfade (600-800ms) */}
      <div
        ref={backdropRef}
        className="absolute inset-0 w-full h-full will-change-transform"
      >
        {slides.map((slide, idx) => {
          const isActive = idx === currentIndex;
          return (
            <div
              key={slide.id}
              className={`absolute inset-0 w-full h-full transition-opacity duration-700 ease-in-out ${
                isActive ? "opacity-100 z-10" : "opacity-0 z-0 pointer-events-none"
              }`}
            >
              <Image
                src={slide.backdrop}
                alt={slide.title}
                fill
                priority={idx === 0 || idx === 1}
                unoptimized
                sizes="100vw"
                className="object-cover object-top"
              />
            </div>
          );
        })}

        {/* Ambient Dark Cinema Gradients */}
        <div className="absolute inset-0 z-10 bg-gradient-to-t from-[#0b0b0f] via-[#0b0b0f]/50 to-transparent" />
        <div className="absolute inset-0 z-10 bg-gradient-to-r from-[#0b0b0f] via-[#0b0b0f]/70 to-transparent w-full lg:w-3/4" />
        <div className="absolute inset-0 z-10 bg-radial-gradient from-transparent via-transparent to-[#0b0b0f]/80 pointer-events-none" />
      </div>

      {/* Main Content Area */}
      <div className="relative z-20 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pb-16 sm:pb-20 w-full flex flex-col justify-end">
        {/* Animated text section: fades and slides smoothly on slide change */}
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={currentSlide.id}
            initial={false}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.25, ease: "easeOut" }}
            className="max-w-2xl flex flex-col gap-3"
          >
            {/* Metadata pill */}
            <div className="flex items-center gap-2.5 text-xs">
              <span className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-600 text-white font-black tracking-wider uppercase text-[10px] shadow-lg shadow-red-600/40">
                TRENDING THIS WEEK
              </span>
              <span className="flex items-center gap-1 text-amber-300 font-bold">
                <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
                {currentSlide.rating}
              </span>
              {currentSlide.year && <span className="text-slate-300 font-medium">{currentSlide.year}</span>}
              {currentSlide.quality && (
                <span className="px-1.5 py-0.5 rounded bg-black/60 text-slate-300 font-semibold text-[10px] border border-white/10">
                  {currentSlide.quality}
                </span>
              )}
              {currentSlide.ageRating && (
                <span className="px-1.5 py-0.5 rounded bg-black/60 text-slate-300 font-semibold text-[10px] border border-white/10">
                  {currentSlide.ageRating}
                </span>
              )}
            </div>

            {/* Cinematic Title or Stylized Movie Logo */}
            {currentSlide.logo_path ? (
              <div className="relative h-16 sm:h-20 md:h-24 w-56 sm:w-72 md:w-80 my-1">
                <Image
                  src={getTMDBImageUrl(currentSlide.logo_path, "original")}
                  alt={currentSlide.title}
                  fill
                  className="object-contain object-left drop-shadow-2xl"
                  priority
                  unoptimized
                />
              </div>
            ) : (
              <h1 className="text-4xl sm:text-6xl lg:text-7xl font-black text-white tracking-tight leading-[1.05] drop-shadow-xl text-gradient uppercase">
                {currentSlide.title}
              </h1>
            )}

            {/* Overview Synopsis */}
            <p className="text-sm sm:text-base text-slate-300 line-clamp-3 leading-relaxed drop-shadow max-w-xl font-normal">
              {currentSlide.description}
            </p>

            {/* Action CTAs */}
            <div className="flex flex-wrap items-center gap-3 pt-3">
              <Link
                href={`/title/${currentSlide.mediaType || "movie"}/${currentSlide.id}`}
                onClick={(e) => {
                  recordMovieStarted({
                    id: currentSlide.id,
                    type: currentSlide.mediaType || "movie",
                    title: currentSlide.title,
                    backdrop_path: currentSlide.backdrop,
                    poster_path: currentSlide.thumbnail,
                  });
                  if (onOpenModal) {
                    e.preventDefault();
                    onOpenModal(activeRawMedia);
                  }
                }}
              >
                <Button
                  variant="primary"
                  size="lg"
                  className="bg-red-600 hover:bg-red-500 text-white shadow-xl shadow-red-600/40 border-0 rounded-xl font-bold px-7"
                >
                  <Play className="w-5 h-5 fill-white mr-1.5" />
                  Watch Now
                </Button>
              </Link>

              <AddToListButton media={activeRawMedia} variant="full" className="h-12 rounded-xl" />

              <Link
                href={`/title/${currentSlide.mediaType || "movie"}/${currentSlide.id}`}
                onClick={(e) => {
                  if (onOpenModal) {
                    e.preventDefault();
                    onOpenModal(activeRawMedia);
                  }
                }}
              >
                <Button variant="secondary" size="lg" className="rounded-xl border border-white/10 bg-white/5 hover:bg-white/15">
                  <Info className="w-5 h-5 mr-1 text-slate-300" />
                  Details
                </Button>
              </Link>

              {/* Sound toggle decoration */}
              <button
                onClick={() => setIsMuted(!isMuted)}
                className="ml-auto p-3 rounded-full bg-black/75 hover:bg-black text-white border border-white/20 transition-all shadow-md"
                aria-label={isMuted ? "Unmute preview" : "Mute preview"}
              >
                {isMuted ? <VolumeX className="w-4 h-4 text-slate-400" /> : <Volume2 className="w-4 h-4 text-violet-400" />}
              </button>
            </div>
          </motion.div>
        </AnimatePresence>

        {/* Thumbnail Selector for Rotating Hero Items */}
        {slides.length > 1 && (
          <div className="hidden sm:flex items-center gap-3 mt-6 pt-4 border-t border-white/10">
            <span className="text-xs uppercase tracking-wider font-semibold text-slate-400">FEATURED:</span>
            {slides.map((item, idx) => {
              const isActive = idx === currentIndex;
              return (
                <button
                  key={item.id}
                  onClick={() => handleSelectSlide(idx)}
                  className={`relative aspect-video w-24 rounded-lg overflow-hidden border transition-all duration-300 cursor-pointer ${
                    isActive
                      ? "border-violet-500 ring-2 ring-violet-500/40 scale-105 opacity-100 shadow-lg shadow-violet-500/20"
                      : "border-white/15 opacity-60 hover:opacity-100"
                  }`}
                  aria-label={`Featured: ${item.title}`}
                >
                  <Image
                    src={item.thumbnail}
                    alt={item.title || "Poster"}
                    fill
                    unoptimized
                    className="object-cover"
                  />
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
