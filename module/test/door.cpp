/*
 * This file is part of mod-wrathbench, an AzerothCore module.
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 Mark Beukers
 * Licensed under the MIT License; see LICENSE in the module's root.
 */

// The way around a shut door-type object, run without an AzerothCore tree:
// WbDoor.h includes nothing of the core's. Built and run by
// scripts/module-route.test.ts; not part of the module (AzerothCore compiles
// src/ only). The worlds are invented and flat: walls the mesh stops at,
// models the door test sees, a leg planner that walks straight lines and
// refuses one through a wall. Prints one line per failed check and exits with
// their count.

#include "WbDoor.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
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

struct Wall
{
    float ax, ay, bx, by;
};

// A flat world: walls the mesh's legs cannot cross, and the shut models the
// door test sees (their boxes, as the test sees a model through its bounds).
struct World
{
    std::vector<Wall> walls;
    std::vector<Door::Box> shut;
};

static float Cross(float ax, float ay, float bx, float by, float cx, float cy)
{
    return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

static bool SegmentsCross(WbVec const& p, WbVec const& q, Wall const& w)
{
    float const d1 = Cross(w.ax, w.ay, w.bx, w.by, p.x, p.y), d2 = Cross(w.ax, w.ay, w.bx, w.by, q.x, q.y);
    float const d3 = Cross(p.x, p.y, q.x, q.y, w.ax, w.ay), d4 = Cross(p.x, p.y, q.x, q.y, w.bx, w.by);
    return ((d1 > 0) != (d2 > 0)) && ((d3 > 0) != (d4 > 0)) && d1 != 0 && d2 != 0 && d3 != 0 && d4 != 0;
}

// Whether p to q runs through the inside of the box (Liang-Barsky clip).
static bool SegmentEntersBox(WbVec const& p, WbVec const& q, Door::Box const& b)
{
    float t0 = 0.0f, t1 = 1.0f;
    float const dx = q.x - p.x, dy = q.y - p.y;
    auto clip = [&](float den, float num) {
        if (den == 0.0f)
            return num > 0.0f;
        float const t = num / den;
        if (den < 0.0f)
        {
            if (t > t1)
                return false;
            t0 = std::max(t0, t);
        }
        else
        {
            if (t < t0)
                return false;
            t1 = std::min(t1, t);
        }
        return true;
    };
    if (!clip(-dx, p.x - b.lowX) || !clip(dx, b.highX - p.x) || !clip(-dy, p.y - b.lowY) || !clip(dy, b.highY - p.y))
        return false;
    return t1 - t0 > 1e-4f;
}

// One leg over the flat mesh: the straight line, or none through a wall.
static auto Straight(World const& w)
{
    return [&w](WbVec const& p, WbVec const& q, std::vector<WbVec>& piece) {
        for (Wall const& wall : w.walls)
            if (SegmentsCross(p, q, wall))
                return false;
        piece = { p, q };
        return true;
    };
}

// The door test over a route: no segment through a shut model.
static auto DoorTest(World const& w)
{
    return [&w](std::vector<WbVec> const& route) {
        for (size_t i = 0; i + 1 < route.size(); ++i)
            for (Door::Box const& b : w.shut)
                if (SegmentEntersBox(route[i], route[i + 1], b))
                    return false;
        return true;
    };
}

// One leg over a mesh with a doorway in its wall and no door in it (the mesh
// is built without game objects): the straight line, or, when a wall stands
// across that, the way through the doorway's gap, `gap` its middle.
static auto ThroughGap(World const& w, WbVec gap)
{
    return [&w, gap](WbVec const& p, WbVec const& q, std::vector<WbVec>& piece) {
        auto open = [&](WbVec const& u, WbVec const& v) {
            for (Wall const& wall : w.walls)
                if (SegmentsCross(u, v, wall))
                    return false;
            return true;
        };
        if (open(p, q))
            piece = { p, q };
        else if (open(p, gap) && open(gap, q))
            piece = { p, gap, q };
        else
            return false;
        return true;
    };
}

// The door test as the module runs it on a way round: along the middle and
// along both sides of a body of `radius` (Door::Offset).
static auto DoorTestWide(World const& w, float radius)
{
    return [&w, radius](std::vector<WbVec> const& route) {
        auto test = DoorTest(w);
        return test(route) && test(Door::Offset(route, radius)) && test(Door::Offset(route, -radius));
    };
}

// A player's bounding radius and the clearance past it.
static constexpr float PAD = 0.4f + Door::AROUND_CLEARANCE;
// A raid boss's ice block: about 3y across, standing on open floor.
static Door::Box const BLOCK{ -1.5f, -1.5f, 1.5f, 1.5f };

static bool OutsideOf(std::vector<WbVec> const& route, Door::Box const& b)
{
    for (WbVec const& p : route)
        if (p.x > b.lowX && p.x < b.highX && p.y > b.lowY && p.y < b.highY)
            return false;
    return true;
}

// The case that earned the rule: a raid running to stand behind an ice block
// for cover, the spot about 4y past the block's centre on the far side. The
// mesh's route runs straight through the block, which the door test refused
// as a shut door; a client walks round it.
static void IceBlockInTheOpen()
{
    World w;
    w.shut = { BLOCK };
    WbVec const a{ -6.0f, 0.4f, 10.0f }, b{ 4.0f, -0.3f, 10.0f };
    Check(!DoorTest(w)({ a, b }), "the straight route runs through the block (the test that refused it)");
    std::vector<WbVec> out;
    bool const ok = Door::Around(BLOCK, a, b, PAD, Straight(w), DoorTest(w), out);
    Check(ok, "a block on open floor has a way around it");
    Check(ok && Near(out.front().x, a.x) && Near(out.front().y, a.y) && Near(out.back().x, b.x) && Near(out.back().y, b.y),
        "the way around starts where the segment did and ends at its end");
    Check(ok && DoorTest(w)(out), "the way around passes the door test whole");
    std::vector<WbVec> wide;
    Check(Door::Around(BLOCK, a, b, PAD, Straight(w), DoorTestWide(w, 0.4f), wide), "and along the body's sides");
    Check(ok && OutsideOf(out, BLOCK), "no point of it is inside the block");
    Check(ok && out.size() == 4, "round one side: the two corners on it between the ends");
    Check(ok && Door::Length(out) < 14.0f, "and no further than that side's walk");
}

// The side with the shorter walk is tried first.
static void ShorterSideFirst()
{
    World w;
    w.shut = { BLOCK };
    WbVec const a{ -6.0f, 1.0f, 0.0f }, b{ 6.0f, 1.0f, 0.0f };
    std::vector<WbVec> out;
    bool const ok = Door::Around(BLOCK, a, b, PAD, Straight(w), DoorTest(w), out);
    bool north = ok;
    for (size_t i = 1; ok && i + 1 < out.size(); ++i)
        north = north && out[i].y > 1.5f;
    Check(north, "a line north of the block's centre goes round its north side");
}

// A door shut across a doorway: the wall runs out from both of its sides and
// the mesh stops at the wall, so every leg past the door's side would cross
// the wall, and the route ends short of the door as before.
static void DoorInADoorway()
{
    World w;
    Door::Box const slab{ -0.25f, -1.3f, 0.25f, 1.3f };
    w.shut = { slab };
    w.walls = { { 0.0f, -30.0f, 0.0f, -1.0f }, { 0.0f, 1.0f, 0.0f, 30.0f } };
    WbVec const a{ -5.0f, 0.0f, 0.0f }, b{ 5.0f, 0.0f, 0.0f };
    Check(!DoorTest(w)({ a, b }), "the doorway's route runs through the shut door");
    std::vector<WbVec> out;
    Check(!Door::Around(slab, a, b, PAD, Straight(w), DoorTest(w), out), "a door shut across a doorway has no way around it");
    Check(out.empty(), "and nothing is handed back");
}

// The same door as the module meets it: the mesh has no door, so the leg from
// one side of it to the other is planned back through the doorway, and it is
// the door test that refuses it. That is what keeps a real door shut.
static void DoorInADoorwayOverTheMesh()
{
    World w;
    Door::Box const slab{ -0.25f, -1.3f, 0.25f, 1.3f };
    w.shut = { slab };
    w.walls = { { 0.0f, -30.0f, 0.0f, -1.0f }, { 0.0f, 1.0f, 0.0f, 30.0f } };
    WbVec const a{ -5.0f, 0.0f, 0.0f }, b{ 5.0f, 0.0f, 0.0f };
    int planned = 0, refused = 0;
    auto leg = ThroughGap(w, { 0.0f, 0.0f, 0.0f });
    auto counted = [&](WbVec const& p, WbVec const& q, std::vector<WbVec>& piece) {
        bool const ok = leg(p, q, piece);
        planned += ok ? 1 : 0;
        return ok;
    };
    auto test = DoorTest(w);
    auto judged = [&](std::vector<WbVec> const& route) {
        bool const ok = test(route);
        refused += ok ? 0 : 1;
        return ok;
    };
    std::vector<WbVec> out;
    Check(!Door::Around(slab, a, b, PAD, counted, judged, out), "a doorway's door planned round over the mesh has no way around it");
    Check(planned >= 6 && refused == 2, "every leg is planned (back through the doorway), and the door test refuses both ways");
}

// A door narrower than its doorway, a gap of 0.3y between its edge and the
// wall: the middle line of a way round can thread the gap, the body cannot.
// Tested along the body's sides too, the way is refused.
static void GapNarrowerThanTheBody()
{
    World w;
    Door::Box const slab{ -0.25f, -1.6f, 0.25f, 1.2f };
    w.shut = { slab };
    w.walls = { { 0.0f, -30.0f, 0.0f, -1.5f }, { 0.0f, 1.5f, 0.0f, 30.0f } };
    WbVec const a{ -5.0f, 0.0f, 0.0f }, b{ 5.0f, 0.0f, 0.0f };
    auto leg = ThroughGap(w, { 0.0f, 1.35f, 0.0f });
    std::vector<WbVec> out;
    Check(Door::Around(slab, a, b, PAD, leg, DoorTest(w), out), "the middle line alone threads the gap beside the door");
    out.clear();
    Check(!Door::Around(slab, a, b, PAD, leg, DoorTestWide(w, 0.4f), out), "along the body's sides it does not: no way round");
}

// The body's sides: each segment moved sideways by its own normal.
static void Offsets()
{
    std::vector<WbVec> const route{ { 0.0f, 0.0f, 1.0f }, { 4.0f, 0.0f, 1.0f }, { 4.0f, 3.0f, 2.0f } };
    std::vector<WbVec> const left = Door::Offset(route, 0.5f);
    Check(left.size() == 4, "two points a segment");
    Check(left.size() == 4 && Near(left[0].x, 0.0f) && Near(left[0].y, 0.5f) && Near(left[1].x, 4.0f) && Near(left[1].y, 0.5f),
        "east: the left side is north");
    Check(left.size() == 4 && Near(left[2].x, 3.5f) && Near(left[2].y, 0.0f) && Near(left[3].x, 3.5f) && Near(left[3].y, 3.0f) && Near(left[3].z, 2.0f),
        "north: the left side is west, at the route's heights");
    std::vector<WbVec> const right = Door::Offset(route, -0.5f);
    Check(right.size() == 4 && Near(right[0].y, -0.5f) && Near(right[2].x, 4.5f), "a negative offset is the right side");
    Check(Door::Offset({ { 1.0f, 1.0f, 0.0f }, { 1.0f, 1.0f, 3.0f } }, 0.5f).empty(), "a segment of no length across the ground is left out");
}

// A doorway door with another opening in the same wall further along: still
// no way around the door itself. The way is the box's corners, not a search
// for another route to the end.
static void DoorwayWithAnotherOpeningFarAlong()
{
    World w;
    Door::Box const slab{ -0.25f, -1.3f, 0.25f, 1.3f };
    w.shut = { slab };
    w.walls = { { 0.0f, -30.0f, 0.0f, -1.0f }, { 0.0f, 1.0f, 0.0f, 20.0f }, { 0.0f, 22.0f, 0.0f, 40.0f } };
    WbVec const a{ -5.0f, 0.0f, 0.0f }, b{ 5.0f, 0.0f, 0.0f };
    std::vector<WbVec> out;
    Check(!Door::Around(slab, a, b, PAD, Straight(w), DoorTest(w), out), "another opening 20y along the wall is no way around this door");
}

// The way round runs into a second shut door on one side and a wall on the
// other: refused, and the route stops at the first as before. Without the
// wall the open side is taken.
static void SecondDoorOnTheWay()
{
    World w;
    Door::Box const second{ -3.0f, 2.0f, 3.0f, 3.5f };
    w.shut = { BLOCK, second };
    w.walls = { { -10.0f, -2.0f, 10.0f, -2.0f } };
    WbVec const a{ -6.0f, 0.5f, 0.0f }, b{ 6.0f, 0.5f, 0.0f };
    std::vector<WbVec> out;
    Check(!Door::Around(BLOCK, a, b, PAD, Straight(w), DoorTest(w), out),
        "a way round that crosses another shut door is refused, and the other side is walled");
    w.walls.clear();
    bool const ok = Door::Around(BLOCK, a, b, PAD, Straight(w), DoorTest(w), out);
    bool south = ok;
    for (size_t i = 1; ok && i + 1 < out.size(); ++i)
        south = south && out[i].y < -1.5f;
    Check(south, "with the wall gone, the side clear of the second door is taken");
}

// A way whose legs wander far (the mesh round something big beside the
// block) is another route to the end, not a way round the block: refused.
static void LongWayRefused()
{
    World w;
    w.shut = { BLOCK };
    WbVec const a{ -6.0f, 0.0f, 0.0f }, b{ 6.0f, 0.0f, 0.0f };
    auto wander = [](WbVec const& p, WbVec const& q, std::vector<WbVec>& piece) {
        piece = { p, { (p.x + q.x) / 2.0f, (p.y + q.y) / 2.0f + (q.y > 0.0f ? 15.0f : -15.0f), 0.0f }, q };
        return true;
    };
    std::vector<WbVec> out;
    Check(!Door::Around(BLOCK, a, b, PAD, wander, DoorTest(w), out), "a way round far longer than the block is not taken");
}

// A body standing against the block, inside the grown box: still walks round.
static void StartingBesideTheBlock()
{
    World w;
    w.shut = { BLOCK };
    WbVec const a{ -2.0f, 0.2f, 0.0f }, b{ 5.0f, 0.0f, 0.0f };
    std::vector<WbVec> out;
    bool const ok = Door::Around(BLOCK, a, b, PAD, Straight(w), DoorTest(w), out);
    Check(ok && DoorTest(w)(out), "a body beside the block walks round it");
}

// The corners each way: the run on each side of the line, in walking order.
static void Sides()
{
    Door::Box const box{ 0.0f, 0.0f, 2.0f, 2.0f };
    {
        auto ways = Door::Sides(box, { -1.0f, 1.0f, 0.0f }, { 3.0f, 1.0f, 0.0f }, 0.0f);
        Check(ways.size() == 2 && ways[0].size() == 2 && ways[1].size() == 2, "a line through the middle: two corners each side");
        bool const south = ways.size() == 2 && Near(ways[0][0].x, 0.0f) && Near(ways[0][0].y, 0.0f) && Near(ways[0][1].x, 2.0f) && Near(ways[0][1].y, 0.0f);
        bool const north = ways.size() == 2 && Near(ways[1][0].x, 0.0f) && Near(ways[1][0].y, 2.0f) && Near(ways[1][1].x, 2.0f) && Near(ways[1][1].y, 2.0f);
        Check(south && north, "each side's corners in the order the walk meets them (equal walks: the right first)");
    }
    {
        // Through the low-x, high-y corner: one corner on the left, three on the right.
        auto ways = Door::Sides(box, { -1.0f, 0.5f, 0.0f }, { 1.5f, 3.0f, 10.0f }, 0.0f);
        Check(ways.size() == 2 && ways[0].size() == 1 && Near(ways[0][0].x, 0.0f) && Near(ways[0][0].y, 2.0f),
            "a line cutting a corner off: the one corner on that side, the shorter walk, first");
        Check(ways.size() == 2 && ways[1].size() == 3 && Near(ways[1][0].x, 0.0f) && Near(ways[1][0].y, 0.0f)
                && Near(ways[1][1].x, 2.0f) && Near(ways[1][1].y, 0.0f) && Near(ways[1][2].x, 2.0f) && Near(ways[1][2].y, 2.0f),
            "the other three, round the box in walking order");
        Check(ways.size() == 2 && Near(ways[0][0].z, 5.0f), "a corner is at the segment's height where it lies along it");
    }
    {
        auto ways = Door::Sides(box, { -1.0f, 1.0f, 0.0f }, { 3.0f, 1.0f, 0.0f }, 0.5f);
        Check(ways.size() == 2 && Near(ways[0][0].x, -0.5f) && Near(ways[0][0].y, -0.5f), "the corners are the grown box's");
    }
    Check(Door::Sides(box, { -1.0f, 5.0f, 0.0f }, { 3.0f, 5.0f, 0.0f }, 0.5f).empty(), "a line that misses the box offers no way");
    Check(Door::Sides(box, { 1.0f, 1.0f, 0.0f }, { 1.0f, 1.0f, 0.0f }, 0.5f).empty(), "nor does a segment of no length");
}

int main()
{
    IceBlockInTheOpen();
    ShorterSideFirst();
    DoorInADoorway();
    DoorInADoorwayOverTheMesh();
    GapNarrowerThanTheBody();
    Offsets();
    DoorwayWithAnotherOpeningFarAlong();
    SecondDoorOnTheWay();
    LongWayRefused();
    StartingBesideTheBlock();
    Sides();
    if (failures == 0)
        std::printf("ok\n");
    return failures;
}
