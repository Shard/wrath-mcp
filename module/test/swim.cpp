/*
 * This file is part of mod-wrathbench, an AzerothCore module.
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 Mark Beukers
 * Licensed under the MIT License; see LICENSE in the module's root.
 */

// Swimming through open water, run without an AzerothCore tree: WbSwim.h
// includes nothing of the core's. Built and run by
// scripts/module-route.test.ts; not part of the module (AzerothCore compiles
// src/ only). The lakes are invented, shaped like the ones that earned each
// rule. Prints one line per failed check and exits with their count.

#include "WbSwim.h"

#include <cmath>
#include <cstdint>
#include <cstdio>

using namespace WrathBench;

static int failures = 0;

static void Check(bool ok, char const* what)
{
    if (ok)
        return;
    ++failures;
    std::printf("FAILED: %s\n", what);
}

static bool Near(float a, float b, float eps = 0.001f)
{
    return std::fabs(a - b) <= eps;
}

// A player on foot (collision height about 2y) and a lake whose surface is at
// z 20 over a bed at z -78: the shape of a lake with a dungeon's way in at
// its bottom.
static constexpr float HEIGHT = 2.0f;
static Swim::Liquid const LAKE{ true, 20.0f, -78.0f };
static Swim::Liquid const DRY{};
static Swim::Liquid const SHALLOWS{ true, 20.0f, 19.0f };
// The same lake over its drain, a hole in the terrain: the grid read has no
// ground there, so no bed.
static Swim::Liquid const DRAIN{ true, 20.0f, Swim::NO_BED };

static void Depths()
{
    Check(Near(Swim::HoldDepth(HEIGHT), 1.55f), "a surface swimmer is held 75% of its height and a margin under the surface");
    Check(Near(Swim::HoldZ(LAKE, HEIGHT), 18.45f), "the hold is under the lake's surface");
    Check(Near(Swim::HoldZ(SHALLOWS, HEIGHT), 19.0f), "never under the bed");
    Check(Swim::Deep(LAKE, HEIGHT) && !Swim::Deep(SHALLOWS, HEIGHT) && !Swim::Deep(DRY, HEIGHT),
        "deep water is deeper than the hold; shallows and dry land are not");

    // The core's swim test at the body: more than 75% of the height under.
    Check(Swim::Swims(LAKE, 18.45f, HEIGHT), "a body at the hold swims");
    Check(!Swim::Swims(LAKE, 18.6f, HEIGHT), "a body under 75% of its height does not");
    Check(Swim::Swims(LAKE, -60.0f, HEIGHT), "a body deep in the lake swims");
    Check(Swim::Swims(LAKE, -78.4f, HEIGHT), "a sample a hair under the bed is still the water (the grid read's own slack)");
    Check(!Swim::Swims(LAKE, -79.0f, HEIGHT), "a body in the bed does not");
    Check(!Swim::Swims(DRY, 0.0f, HEIGHT), "no water, no swim");

    // Under the surface: lower than the hold by more than a yard.
    Check(!Swim::Below(LAKE, 18.45f, HEIGHT), "a surface swimmer is not under the surface");
    Check(!Swim::Below(LAKE, 17.6f, HEIGHT), "nor a z read off one, a little under the hold");
    Check(Swim::Below(LAKE, 17.4f, HEIGHT), "a yard past the hold is under it");
    Check(Swim::Below(LAKE, -73.0f, HEIGHT), "a way in at the lake's bottom is under the surface");
    Check(!Swim::Below(LAKE, 25.0f, HEIGHT), "a point over the lake is not");
    Check(!Swim::Below(DRY, -73.0f, HEIGHT), "a point under dry land is not water at all");
    // Over a hole in the terrain the water is bottomless to the read.
    Check(Swim::Deep(DRAIN, HEIGHT) && Near(Swim::HoldZ(DRAIN, HEIGHT), 18.45f), "a drain is deep, its hold under the surface");
    Check(Swim::Swims(DRAIN, -48.5f, HEIGHT) && Swim::Below(DRAIN, -48.5f, HEIGHT), "a tunnel's mouth in a drain is under the surface");
    Check(!Swim::Swims(DRAIN, 19.0f, HEIGHT), "but not above the swim threshold");
    // A mounted body is taller: its hold is deeper.
    Check(!Swim::Below(LAKE, 16.0f, 4.0f) && Swim::Below(LAKE, 14.0f, 4.0f), "a taller body's hold is deeper");
}

static void Pitches()
{
    Check(Near(Swim::Pitch({ 0, 0, 0 }, { 10, 0, 0 }), 0.0f), "a level line is level");
    Check(Near(Swim::Pitch({ 0, 0, 0 }, { 10, 0, -10 }), -0.7853982f), "a 45 degree dive pitches down");
    Check(Near(Swim::Pitch({ 0, 0, 0 }, { 0, 0, -90 }), -1.5707963f), "straight down is -90 degrees");
    Check(Near(Swim::Pitch({ 0, 0, -90 }, { 0, 0, 0 }), 1.5707963f), "straight up is +90 degrees");
}

static void Plans()
{
    // On land or at the surface, to land or the surface: the mesh, as before.
    Swim::Plan p = Swim::Choose({ false, false, false, false });
    Check(!p.water, "land to land is the mesh's");
    p = Swim::Choose({ true, false, false, true });
    Check(!p.water, "a surface swim to a point at the surface is the mesh's (the surface swim as before)");

    // A dive: from the surface, straight down when the body swims, else the
    // mesh to the surface over the point, then down.
    p = Swim::Choose({ true, false, true, true });
    Check(p.water && p.direct && !p.ascend && p.dive, "a swimmer diving tries the straight line, then the surface over the point");
    p = Swim::Choose({ false, false, true, true });
    Check(p.water && !p.direct && !p.ascend && p.dive, "from the shore, the mesh to the water over the point, then the dive");

    // Under the surface: a straight line to water, else up first.
    p = Swim::Choose({ true, true, true, true });
    Check(p.water && p.direct && p.ascend && p.dive, "under water to under water: the straight line, else up, across and down");
    p = Swim::Choose({ true, true, false, true });
    Check(p.water && p.direct && p.ascend && !p.dive, "under water to the surface: the straight line, else up and across");
    p = Swim::Choose({ true, true, false, false });
    Check(p.water && !p.direct && p.ascend && !p.dive, "under water to the shore: up, then the mesh, and the climb out is its own");
}

// A straight line judged against a lake with a rock shelf: samples are
// clear while they are in the water and not inside the shelf.
static void Lines()
{
    auto inLake = [](WbVec const&, WbVec const& at) { return Swim::Swims(LAKE, at.z, HEIGHT); };
    Swim::Line l = Swim::Walk({ 0, 0, 18.45f }, { 0, 0, -73.0f }, 23, inLake);
    Check(l.clear && l.judged == 23 && Near(l.reached.z, -73.0f), "a dive through open water is clear to its end");

    // Into the bed: clear as far as the last sample in the water.
    l = Swim::Walk({ 0, 0, 18.45f }, { 0, 0, -98.45f }, 29, inLake);
    Check(!l.clear && l.reached.z >= -78.5f && l.reached.z < -74.0f, "a dive into the bed stops at the last sample in the water");

    // Up out of the water: the samples above the hold do not swim.
    l = Swim::Walk({ 0, 0, -40.0f }, { 0, 0, 30.0f }, 18, inLake);
    Check(!l.clear && l.reached.z < 18.5f && l.reached.z > 14.0f, "a line up out of the water stops under the surface");

    // A shelf of rock between z -20 and -30 for x in [10, 20]: the judge's
    // line-of-sight part.
    auto shelf = [](WbVec const& from, WbVec const& at) {
        if (!Swim::Swims(LAKE, at.z, HEIGHT))
            return false;
        bool const inside = at.x >= 10.0f && at.x <= 20.0f && at.z <= -20.0f && at.z >= -30.0f;
        bool const crossed = from.x < 10.0f && at.x > 20.0f && at.z <= -20.0f && at.z >= -30.0f;
        return !inside && !crossed;
    };
    l = Swim::Walk({ 0, 0, -25.0f }, { 40, 0, -25.0f }, 10, shelf);
    Check(!l.clear && Near(l.reached.x, 8.0f), "a line into a shelf stops at the last clear sample before it");
    l = Swim::Walk({ 0, 0, -10.0f }, { 40, 0, -10.0f }, 10, shelf);
    Check(l.clear, "a line over the shelf is clear");

    // At least one sample, the end itself, however short the line.
    int calls = 0;
    l = Swim::Walk({ 0, 0, -10.0f }, { 0.5f, 0, -10.0f }, 0, [&](WbVec const&, WbVec const&) { ++calls; return true; });
    Check(l.clear && calls == 1 && Near(l.reached.x, 0.5f), "a short line judges its end");
}

int main()
{
    Depths();
    Pitches();
    Plans();
    Lines();
    if (failures == 0)
        std::printf("ok\n");
    return failures;
}
