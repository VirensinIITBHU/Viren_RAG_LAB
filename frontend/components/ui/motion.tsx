"use client";

import { MotionConfig } from "motion/react";
import type { ReactNode } from "react";

/** One spring for everything that glides, so the app moves with one hand. */
export const GLIDE = { type: "spring", duration: 0.32, bounce: 0.12 } as const;
export const FADE = { duration: 0.15 } as const;

/** With "reduce motion" on, Motion drops movement and keeps the fades. */
export const Motion = ({ children }: { children: ReactNode }) => <MotionConfig reducedMotion="user" transition={GLIDE}>{children}</MotionConfig>;
