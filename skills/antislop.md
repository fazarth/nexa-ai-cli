---
name: antislop
description: Anti-AI-slop rules for UI, copywriting, and code quality. Eliminates generic filler, purposeless decoration, and weak defaults.
---

# Antislop Skill

1. **Zero Filler Prose**: Never open with "Certainly!", "Great question!", "Revolusioner", "Seamless", "Cutting-edge", or "Game-changer". Lead with substance.
2. **Purpose Test for UI**: Every visual element (card, badge, gradient, border, animation) must serve hierarchy, readability, or actionability. Reject decorative clutter and cookie-cutter SaaS card grids.
3. **Typography & Contrast**: Pair intentional type scales and weights; ensure readable contrast (>= 4.5:1 for body text) and proper responsive reflow across mobile and desktop.
4. **Code Hygiene**: Remove redundant comments that narrate obvious lines ("// increment counter"). Keep comments only for non-obvious invariants and architectural constraints.
5. **Verification Gate**: Inspect real DOM/CSS/rendered output and edge states (empty, loading, error) before declaring UI work done.
