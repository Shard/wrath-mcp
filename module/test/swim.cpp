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

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <string>
#include <unordered_set>
#include <utility>
#include <vector>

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
    Check(p.water && !p.direct && p.walk && p.ascend && !p.dive,
        "under water to dry land: the mesh from where the body is (out of a drain along its floor), else up, then the mesh");
    Check(!Swim::Choose({ true, true, true, true }).walk && !Swim::Choose({ true, true, false, true }).walk
            && !Swim::Choose({ true, false, true, true }).walk,
        "never the walk from water to water, nor from a swimmer at the surface");
    p = Swim::Choose({ false, false, true, true });
    Check(p.walk && p.dive, "from dry land to under the surface: the mesh to the point itself (back into a drain), else the dive");

    // A surface swim the mesh refused (Blackfathom's pool, pieces of water
    // mesh with no link between them): the straight line, and only then.
    Check(Swim::Across({ true, false, false, true }, true), "a swimmer to water the mesh has no route to swims the line");
    Check(!Swim::Across({ true, false, false, true }, false), "a surface swim the mesh routes stays the mesh's");
    Check(!Swim::Across({ true, false, false, false }, true), "never to dry land");
    Check(!Swim::Across({ false, false, false, true }, true), "never from the shore");
    Check(!Swim::Across({ true, true, false, true }, true) && !Swim::Across({ true, false, true, true }, true),
        "under the surface at either end is Choose's");
}

// Which refusal a move through water answers with: the direct line's when it
// was tried, whatever leg after it failed; else the leg's own.
static void Answers()
{
    using Swim::Leg;
    Check(Swim::Answer(true, Leg::Ascend) == Leg::Direct, "a swimmer's refused direct line stands for the swim up after it");
    Check(Swim::Answer(true, Leg::Mesh) == Leg::Direct, "and for the mesh's route between the surfaces");
    Check(Swim::Answer(true, Leg::Dive) == Leg::Direct, "and for the dive at the route's end, a point the line never passes");
    Check(Swim::Answer(false, Leg::Dive) == Leg::Dive && Swim::Answer(false, Leg::Mesh) == Leg::Mesh
            && Swim::Answer(false, Leg::Ascend) == Leg::Ascend,
        "with no direct line (from the shore), the leg that failed answers");
    Check(Swim::Answer(true, Leg::Mesh, true) == Leg::Mesh,
        "a ledge to fall from or a shut door on the mesh's route is the mesh's own answer: force or the door takes it");
}

// Which route points a swimmer crosses at the surface, and where the walker
// holds the body over each: the lake from the Coilfang one, its bed over a
// cave with water of its own, a drain through a hole in its bed.
static void Surfaces()
{
    auto open = [] { return true; };
    auto roofed = [] { return false; };
    auto unasked = [] { Check(false, "line of sight is asked only over a hole"); return true; };
    // A route point on the lake bed, the read the lake's: lifted, with no
    // line of sight asked.
    Check(Swim::Surfaced(LAKE, -78.0f, HEIGHT, unasked), "a point on a lake bed is crossed at the surface");
    // The read takes the floor nearest under the point: in a dry cave under
    // the bed there is no water (DRY); in a cave's own pool its water, whose
    // surface is the pool's.
    static Swim::Liquid const CAVE_POOL{ true, -70.7f, -85.0f };
    Check(!Swim::Surfaced(DRY, -90.0f, HEIGHT, unasked), "a dry cave under a lake is not lifted");
    Check(Swim::Surfaced(CAVE_POOL, -85.0f, HEIGHT, unasked) && Swim::Surfaced(CAVE_POOL, -71.0f, HEIGHT, unasked)
            && !Swim::Surfaced(CAVE_POOL, -60.0f, HEIGHT, unasked),
        "a cave pool's bed is crossed at the pool's own surface, and a cave floor over it is not water");
    Check(!Swim::Surfaced(LAKE, 21.5f, HEIGHT, unasked), "a deck over the water is not lifted");
    Check(!Swim::Surfaced(SHALLOWS, 19.0f, HEIGHT, unasked), "a ford is walked");
    // Over a hole the water is bottomless: lifted only where it is open up
    // to the surface.
    Check(Swim::Surfaced(DRAIN, -30.0f, HEIGHT, open), "a grate over a drain, open above, is crossed at the surface");
    Check(!Swim::Surfaced(DRAIN, -49.0f, HEIGHT, roofed), "the drain's floor under its roof stays where it is");

    // The z a route point is read at: on the terrain within half a yard of it.
    Check(Near(Swim::ReadZ(-24.7f, -24.42f), -24.42f), "a point a hair under the bed is read on it");
    Check(Near(Swim::ReadZ(-24.0f, -24.42f), -24.0f), "a point over the bed is read where it is");
    Check(Near(Swim::ReadZ(-30.0f, -24.42f), -30.0f), "a point well under the terrain (a cave) is read where it is");
    Check(Near(Swim::ReadZ(-49.0f, -100000.0f), -49.0f), "over a hole there is no terrain to read on");

    // The walker's pose at the route's z.
    Swim::Pose p = Swim::PoseAt(LAKE, 20.0f, HEIGHT);
    Check(p.swimming && Near(p.z, 18.45f), "a lifted point is swum at the hold");
    p = Swim::PoseAt(LAKE, -78.0f, HEIGHT);
    Check(p.swimming && Near(p.z, 18.45f), "over a lake with a bed the body swims at the hold whatever the route's z");
    p = Swim::PoseAt(SHALLOWS, 19.5f, HEIGHT);
    Check(!p.swimming && Near(p.z, 19.0f), "a ford is waded on its bed");
    p = Swim::PoseAt(LAKE, 21.5f, HEIGHT);
    Check(!p.swimming && Near(p.z, 21.5f), "a deck is walked");
    p = Swim::PoseAt(DRY, 5.0f, HEIGHT);
    Check(!p.swimming && Near(p.z, 5.0f), "dry land is walked");
    p = Swim::PoseAt(DRAIN, 20.0f, HEIGHT);
    Check(p.swimming && Near(p.z, 18.45f), "over a hole, a route at the surface is swum at the hold");
    p = Swim::PoseAt(DRAIN, -49.0f, HEIGHT);
    Check(!p.swimming && Near(p.z, -49.0f), "and a route on the drain's floor is walked where it is");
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

// A swim across a pool with a slab lying on it, its lip in the water: the
// shape of Blackfathom's flooded temple. The surface is at z 20 over a bed
// at 14.75 on the near side and 11 on the far side; the slab stands across
// x in [10, 12] from over the water down to z 19, so a body's middle (a yard
// over its feet) passes under it only with its feet under z 18.
static void Crossings()
{
    Swim::Liquid const nearSide{ true, 20.0f, 14.75f };
    Swim::Liquid const farSide{ true, 20.0f, 11.0f };
    float const hold = Swim::HoldZ(nearSide, HEIGHT);
    Check(Near(Swim::UnderZ(nearSide, farSide, HEIGHT), 16.6f), "under is midway between the hold and the higher bed");
    Check(Near(Swim::UnderZ(farSide, nearSide, HEIGHT), 16.6f), "whichever end the body is at");
    Check(Near(Swim::UnderZ(LAKE, LAKE, HEIGHT), 15.45f), "never deeper under the hold than a body's height and a yard");
    Check(Near(Swim::UnderZ(DRAIN, DRAIN, HEIGHT), 15.45f), "nor over a hole in the terrain");
    Check(Near(Swim::UnderZ(SHALLOWS, LAKE, HEIGHT), 18.45f), "and not under the hold where the water has no room");

    int lines = 0;
    auto pool = [&](bool slab) {
        return [&lines, slab, nearSide, farSide](WbVec const& from, WbVec const& to) {
            ++lines;
            float const len = std::sqrt((to.x - from.x) * (to.x - from.x) + (to.z - from.z) * (to.z - from.z));
            return Swim::Walk(from, to, uint32_t(std::ceil(len / Swim::SAMPLE_YARDS)), [&](WbVec const& clear, WbVec const& at) {
                if (!Swim::Swims(at.x < 11.0f ? nearSide : farSide, at.z, HEIGHT))
                    return false;
                bool const crosses = (clear.x < 10.0f && at.x > 10.0f) || (clear.x > 12.0f && at.x < 12.0f)
                    || (at.x >= 10.0f && at.x <= 12.0f);
                return !(slab && crosses && std::max(clear.z, at.z) + HEIGHT * 0.5f >= 19.0f);
            });
        };
    };
    WbVec const from{ 0, 0, hold }, to{ 20, 0, hold };

    Swim::Crossing c = Swim::Cross(from, to, Swim::UnderZ(nearSide, farSide, HEIGHT), pool(false));
    Check(c.clear && !c.under && lines == 1, "open water is crossed on the straight line, and nothing else is judged");

    lines = 0;
    c = Swim::Cross(from, to, Swim::UnderZ(nearSide, farSide, HEIGHT), pool(true));
    Check(c.clear && c.under && lines == 4, "a slab across the surface line is swum under: down, across, up");
    Check(Near(c.down.x, 0.0f) && Near(c.down.z, 16.6f) && Near(c.over.x, 20.0f) && Near(c.over.z, 16.6f),
        "straight down where the body is, and up under the point");
    Check(!c.line.clear && Near(c.line.reached.x, 8.0f), "the surface line's own verdict is kept");

    c = Swim::Cross(to, from, Swim::UnderZ(farSide, nearSide, HEIGHT), pool(true));
    Check(c.clear && c.under, "and back the same way");

    // A slab down to the bed: no leg under it either, and the refusal is the surface line's.
    auto wall = [&](WbVec const& a, WbVec const& b) {
        return Swim::Walk(a, b, 5, [&](WbVec const& clear, WbVec const& at) { return !(clear.x < 10.0f && at.x > 10.0f); });
    };
    c = Swim::Cross(from, to, Swim::UnderZ(nearSide, farSide, HEIGHT), wall);
    Check(!c.clear && !c.under && Near(c.line.reached.x, 8.0f) && Near(c.line.reached.z, hold),
        "a wall to the bed refuses the swim with the surface line's last clear point");

    // No room under the hold: only the line is judged.
    lines = 0;
    c = Swim::Cross(from, to, hold, pool(true));
    Check(!c.clear && lines == 1, "with no depth to go under at, the surface line's refusal stands");
}

// The crossing to ground the mesh does not link: who tries it, which
// crossings, and the route its legs make.
static void Bridging()
{
    Check(Swim::Bridges(true, true, false), "a refused move to an island's ground, from above the surface, crosses");
    Check(!Swim::Bridges(false, true, false), "a route the mesh has needs no crossing");
    Check(!Swim::Bridges(true, false, false), "nor does a refusal whose point the start's own mesh holds");
    Check(!Swim::Bridges(true, true, true), "a body under the surface plans its own legs");

    // Three ways across a temple pool, one of them twice, and a long one.
    std::vector<Swim::Shore> shores{
        { { 0.0f, 0.0f, 0.0f }, { 30.0f, 0.0f, 0.0f }, 30.0f },
        { { 0.0f, 10.0f, 0.0f }, { 12.0f, 10.0f, 0.0f }, 12.0f },
        { { 0.5f, 10.5f, 0.0f }, { 12.5f, 10.0f, 0.0f }, 12.1f },
        { { 0.0f, 20.0f, 0.0f }, { 17.0f, 20.0f, 0.0f }, 17.0f },
    };
    std::vector<Swim::Shore> kept = Swim::Shortest(shores, 2, 4.0f);
    Check(kept.size() == 2 && Near(kept[0].yards, 12.0f) && Near(kept[1].yards, 17.0f),
        "the shortest crossings first, the same one never twice, at most the cap");
    kept = Swim::Shortest(shores, 8, 4.0f);
    Check(kept.size() == 3 && Near(kept[2].yards, 30.0f), "every other crossing under a higher cap");

    // The pairing across a pool with a slab lying on it, the mesh's water in
    // pieces: the island's side (polygons 100, 101 at x 12) and the start's
    // side (1, 2 at x 2) with slivers under the slab's edge between them,
    // nearer the island's water than the start's side is: one of two
    // polygons (200, 201 at x 10.5) and one alone (300). The start's side is
    // one piece with dry land beside it (polygon 3), whichever the body
    // starts on, the water or the ledge.
    struct Piece
    {
        int ref;
        float x, y;
        int part;
    };
    std::vector<Piece> const pool{
        { 1, 2.0f, 0.0f, 0 }, { 2, 2.0f, 5.0f, 0 }, { 3, -4.0f, 0.0f, 0 },
        { 100, 12.0f, 0.0f, 1 }, { 101, 12.0f, 5.0f, 1 },
        { 200, 10.5f, 0.0f, 2 }, { 201, 10.5f, 5.0f, 2 }, { 300, 11.0f, 20.0f, 3 },
    };
    auto partOf = [&](int ref) {
        for (Piece const& p : pool)
            if (p.ref == ref)
                return p.part;
        return -1;
    };
    for (int startRef : { 1, 3 })
    {
        int const startPart = partOf(startRef);
        int floods = 0;
        std::vector<int> flooded;
        auto nearestFrom = [&](float x, float y) {
            return [&pool, x, y](std::unordered_set<int> const& barred, int* ref) {
                float best = 25.0f * 25.0f;
                *ref = 0;
                for (Piece const& p : pool)
                {
                    float const d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
                    if (p.ref != 3 && !barred.count(p.ref) && d <= best)
                    {
                        best = d;
                        *ref = p.ref;
                    }
                }
                return *ref != 0;
            };
        };
        auto island = [&](int ref, std::vector<int>& closed, std::vector<int>& open) {
            ++floods;
            flooded.push_back(ref);
            int const part = partOf(ref);
            for (Piece const& p : pool)
                if (p.part == part)
                    (part == startPart ? open : closed).push_back(p.ref);
            return part != startPart;
        };
        auto never = [] { return false; };
        std::unordered_set<int> barred{ 100, 101 }, reached;
        uint32_t stepped = 0;
        int across = 0;

        // As the pairing was: the nearest water alone, a sliver, dropped.
        std::unordered_set<int> once = barred, onceReached;
        Check(Swim::NearestAcross<int>(nearestFrom(12.0f, 0.0f), island, never, once, onceReached, 0, &across, &stepped)
                == Swim::Pairing::None && stepped == 1,
            "the nearest water across from the island's is a sliver under the slab, which the start does not reach");

        stepped = 0;
        floods = 0;
        flooded.clear();
        Swim::Pairing got = Swim::NearestAcross<int>(nearestFrom(12.0f, 0.0f), island, never, barred, reached, 8, &across, &stepped);
        Check(got == Swim::Pairing::Found && across == 1 && stepped == 1 && floods == 2,
            "stepped past the sliver, the start's own side is across, from the water or the ledge beside it");
        Check(barred.count(200) && barred.count(201) && reached.count(1), "the sliver stays barred, the start's side known");
        Check(barred.count(200) && barred.count(201) && reached.count(2) && reached.count(3),
            "the start's whole side is known from that one flood");
        got = Swim::NearestAcross<int>(nearestFrom(12.0f, 5.0f), island, never, barred, reached, 8, &across, &stepped);
        Check(got == Swim::Pairing::Found && across == 2 && stepped == 1 && floods == 2,
            "the sliver's other polygon is not flooded again, nor water known reachable");
        got = Swim::NearestAcross<int>(nearestFrom(11.5f, 19.0f), island, never, barred, reached, 8, &across, &stepped);
        Check(got == Swim::Pairing::Found && across == 2 && stepped == 2 && floods == 3,
            "a second sliver is stepped past, once");
        Check(std::count(flooded.begin(), flooded.end(), 200) + std::count(flooded.begin(), flooded.end(), 201) == 1,
            "each third island is flooded once");

        // More slivers than the cap: no pairing. A spent budget: none either,
        // said as such, before the flood.
        std::unordered_set<int> fresh{ 100, 101 }, none;
        stepped = 0;
        Check(Swim::NearestAcross<int>(nearestFrom(11.5f, 19.0f), island, never, fresh, none, 1, &across, &stepped)
                == Swim::Pairing::None && stepped == 2,
            "past at most the cap of third islands, the one after it ends the look");
        fresh = { 100, 101 };
        floods = 0;
        Check(Swim::NearestAcross<int>(nearestFrom(12.0f, 0.0f), island, [] { return true; }, fresh, none, 8, &across, &stepped)
                == Swim::Pairing::Spent && floods == 0,
            "a spent budget floods nothing more");
        fresh = { 100, 101 };
        none.clear();
        floods = 0;
        stepped = 0;
        Check(Swim::NearestAcross<int>(nearestFrom(12.0f, 0.0f), island, [&] { return floods >= 1; }, fresh, none, 8, &across, &stepped)
                    == Swim::Pairing::Spent
                && floods == 1 && stepped == 1 && fresh.count(200),
            "a budget spent after a step ends the look there, the sliver found still barred");
    }

    // Walk to the water, swim across (down, over, up), walk on.
    std::vector<WbVec> points;
    std::vector<uint8_t> segs;
    Swim::Join(points, segs, { { 0, 0, 5 }, { 4, 0, 3 }, { 8, 0, 1 } }, {}, 1);
    Check(points.size() == 3 && segs.size() == 2 && segs[0] == 0 && segs[1] == 0, "the walk to the water is walked");
    Swim::Join(points, segs, { { 8, 0, 0.5f }, { 8, 0, -2 }, { 20, 0, -2 }, { 20, 0, 0.5f } }, { 1, 1, 1 }, 1);
    Check(points.size() == 7 && segs.size() == 6 && segs[2] == 1 && segs[5] == 1,
        "the crossing is swum, joined to the walk by a swum segment from the route's end to the hold");
    Swim::Join(points, segs, { { 20, 0, 0.5f }, { 24, 0, 2 }, { 30, 0, 4 } }, {}, 1);
    Check(points.size() == 9 && segs.size() == 8 && segs[6] == 0 && segs[7] == 0,
        "the walk on starts where the swim ends, and is walked");
    Check(segs.size() + 1 == points.size(), "one flag a segment");

    // The crossings tried in turn, each in stages, under a time budget.
    std::vector<std::pair<size_t, uint32_t>> judged;
    auto refuseFirst = [&](size_t i, uint32_t k) -> char const* {
        judged.emplace_back(i, k);
        return i == 0 && k == 2 ? "line" : nullptr;
    };
    Swim::Attempt at = Swim::TryShores(3, 4, [] { return false; }, refuseFirst);
    Check(at.taken == 1 && at.tried == 2 && !at.spent, "a crossing refused at a stage gives way to the next, which is taken");
    Check(judged.size() == 7 && judged[2] == std::make_pair(size_t(0), 2u) && judged[3] == std::make_pair(size_t(1), 0u),
        "a refused crossing's later stages are not judged");
    at = Swim::TryShores(2, 3, [] { return false; }, [](size_t i, uint32_t) -> char const* { return i == 0 ? "shallow" : "walk_short"; });
    Check(at.taken == -1 && at.tried == 2 && std::string(at.reason) == "walk_short", "none taken: the last refusal is the reason");
    at = Swim::TryShores(0, 3, [] { return false; }, [](size_t, uint32_t) -> char const* { return nullptr; });
    Check(at.taken == -1 && std::string(at.reason) == "no_shore", "no crossing to try");
    int stages = 0;
    at = Swim::TryShores(3, 4, [&] { return stages >= 5; }, [&](size_t, uint32_t k) -> char const* {
        ++stages;
        return k == 3 ? "door" : nullptr;
    });
    Check(at.spent && std::string(at.reason) == "budget" && at.taken == -1 && stages == 5 && at.tried == 2,
        "a spent budget ends the search before the next stage, whatever is left");

    // The misses: what a search depends on, for a while, a few of them.
    Swim::Misses misses;
    Swim::MissKey const k{ 1, 101, 202, 303, 203, false };
    misses.Remember(k, 1000);
    Check(misses.Known(k, 1000) && misses.Known(k, 1000 + Swim::Misses::LIFE_MS - 1), "the same search is known for a while");
    Swim::MissKey other = k;
    other.end = 204;
    Check(!misses.Known(other, 1000), "another point on the same island is searched: the last leg is the point's");
    // A miss no crossing got as far as the last leg for is the island's (`end` 0).
    Swim::MissKey island = k;
    island.end = 0;
    misses.Remember(island, 1000);
    Swim::MissKey anyPoint = other;
    anyPoint.end = 0;
    Check(misses.Known(anyPoint, 1000), "a miss before the last leg is known for any point on the island");
    misses.entries.clear();
    misses.Remember(k, 1000);
    other = k;
    other.heightCm = 312;
    Check(!misses.Known(other, 1000), "a taller body (a mount) searches again");
    other = k;
    other.force = true;
    Check(!misses.Known(other, 1000), "a forced move searches again: its legs may take ledges");
    Check(!misses.Known(k, 1000 + Swim::Misses::LIFE_MS), "and not after its time");
    misses.Remember(k, 2000);
    other = k;
    other.map = 48;
    Check(!misses.Known(other, 2000) && misses.entries.empty() && !misses.Known(k, 2000),
        "a lookup on another map clears them");
    for (uint64_t i = 0; i < Swim::Misses::CAP + 2; ++i)
    {
        Swim::MissKey e = k;
        e.end = 1000 + i;
        misses.Remember(e, 3000 + int64_t(i));
    }
    Swim::MissKey first = k, last = k;
    first.end = 1000;
    last.end = 1000 + Swim::Misses::CAP + 1;
    Check(misses.entries.size() == Swim::Misses::CAP && !misses.Known(first, 3100) && misses.Known(last, 3100),
        "at most a few, the oldest replaced first: two islands asked in turn are both kept");
}

int main()
{
    Depths();
    Pitches();
    Plans();
    Answers();
    Surfaces();
    Lines();
    Crossings();
    Bridging();
    if (failures == 0)
        std::printf("ok\n");
    return failures;
}
