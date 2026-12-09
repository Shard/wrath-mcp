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
// models the door test sees (their boxes, unless a case gives a model gaps),
// and planners that walk straight lines or, like the mesh, through openings.
// What is tested is the module's own code: Door::Around, Door::Accepts (the
// geometric guard and the three lines), Door::RouteAround, Door::MayTry and
// the splices. Only the door test over one line is a stub here, and it keeps
// the core's exemption for a body leaving a model it is inside, as
// DoorStops does. Prints one line per failed check and exits with their count.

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

// A shut model the door test sees: its box, and whether the line test sees
// it at all (`gappy`: bars or gaps at body height that a line passes between).
struct Model
{
    Door::Box box;
    bool gappy{false};
};

// A flat world: walls the mesh's legs cannot cross, and the shut models.
struct World
{
    std::vector<Wall> walls;
    std::vector<Model> shut;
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

// The door test over one line, as FirstShutDoor runs it: no segment through a
// shut model, except, with `leaving`, a segment that starts inside one (the
// core's exemption for a body leaving a model, DoorStops's look behind).
static auto LineTest(World const& w)
{
    return [&w](std::vector<WbVec> const& line, bool leaving) {
        for (size_t i = 0; i + 1 < line.size(); ++i)
            for (Model const& m : w.shut)
            {
                if (m.gappy || !Door::Enters(m.box, line[i], line[i + 1], 0.0f))
                    continue;
                if (leaving && Door::Inside(m.box, line[i], 0.0f))
                    continue;
                return false;
            }
        return true;
    };
}

// The module's acceptance of a way round `own`: Door::Accepts over the stub.
static auto Accepting(World const& w, Door::Box const& own, float radius)
{
    return [&w, own, radius](std::vector<WbVec> const& way) { return Door::Accepts(way, own, 0.0f, radius, LineTest(w)); };
}

static bool WallsOpen(World const& w, WbVec const& u, WbVec const& v)
{
    for (Wall const& wall : w.walls)
        if (SegmentsCross(u, v, wall))
            return false;
    return true;
}

// One leg: the straight line, or none through a wall.
static auto Straight(World const& w)
{
    return [&w](WbVec const& p, WbVec const& q, std::vector<WbVec>& piece) {
        if (!WallsOpen(w, p, q))
            return false;
        piece = { p, q };
        return true;
    };
}

// One leg over a mesh with openings in its walls and no door in them (the
// mesh is built without game objects): the straight line, or, when a wall
// stands across that, the shortest way through one opening (`gaps`, their
// middles), as the mesh would plan it.
static auto ThroughGaps(World const& w, std::vector<WbVec> gaps)
{
    return [&w, gaps](WbVec const& p, WbVec const& q, std::vector<WbVec>& piece) {
        if (WallsOpen(w, p, q))
        {
            piece = { p, q };
            return true;
        }
        float best = 1e9f;
        for (WbVec const& g : gaps)
            if (WallsOpen(w, p, g) && WallsOpen(w, g, q) && Door::Length({ p, g, q }) < best)
            {
                best = Door::Length({ p, g, q });
                piece = { p, g, q };
            }
        return best < 1e9f;
    };
}

// A player's bounding radius and the clearance past it.
static constexpr float RADIUS = 0.4f;
static constexpr float PAD = RADIUS + Door::AROUND_CLEARANCE;
// A raid boss's ice block: about 3y across, standing on open floor.
static Door::Box const BLOCK{ -1.5f, -1.5f, 1.5f, 1.5f };
// A door slab across a doorway in a wall along x = 0.
static Door::Box const SLAB{ -0.25f, -1.3f, 0.25f, 1.3f };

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
    w.shut = { { BLOCK } };
    WbVec const a{ -6.0f, 0.4f, 10.0f }, b{ 4.0f, -0.3f, 10.0f };
    Check(!LineTest(w)({ a, b }, true), "the straight route runs through the block (the test that refused it)");
    std::vector<WbVec> out;
    bool const ok = Door::Around(BLOCK, a, b, PAD, Straight(w), Accepting(w, BLOCK, RADIUS), out);
    Check(ok, "a block on open floor has a way around it, taken by Accepts");
    Check(ok && Near(out.front().x, a.x) && Near(out.front().y, a.y) && Near(out.back().x, b.x) && Near(out.back().y, b.y),
        "the way around starts where the segment did and ends at its end");
    Check(ok && OutsideOf(out, BLOCK), "no point of it is inside the block");
    Check(ok && out.size() == 6, "along the segment to the grown box, round one side's two corners, and on from where it leaves the box");
    Check(ok && Door::Length(out) < 15.0f, "and no further than that side's walk");
    Check(ok && Near(out[1].x, -2.4f, 0.01f) && Near(out[4].x, 2.4f, 0.01f), "it meets and leaves the box on the segment, the grown box's faces");
}

// The side with the shorter walk is tried first.
static void ShorterSideFirst()
{
    World w;
    w.shut = { { BLOCK } };
    WbVec const a{ -6.0f, 1.0f, 0.0f }, b{ 6.0f, 1.0f, 0.0f };
    std::vector<WbVec> out;
    bool const ok = Door::Around(BLOCK, a, b, PAD, Straight(w), Accepting(w, BLOCK, RADIUS), out);
    bool north = ok && out.size() == 6;
    for (size_t i = 2; north && i + 2 < out.size(); ++i)
        north = north && out[i].y > 1.5f;
    Check(north, "a line north of the block's centre goes round its north side");
}

// A door shut across a doorway, as the module meets it: the mesh has no door,
// so the leg from one side of it to the other is planned back through the
// doorway, and Accepts refuses that.
static void DoorInADoorway()
{
    World w;
    w.shut = { { SLAB } };
    w.walls = { { 0.0f, -30.0f, 0.0f, -1.0f }, { 0.0f, 1.0f, 0.0f, 30.0f } };
    WbVec const a{ -5.0f, 0.0f, 0.0f }, b{ 5.0f, 0.0f, 0.0f };
    Check(!LineTest(w)({ a, b }, true), "the doorway's route runs through the shut door");
    int planned = 0, judged = 0;
    auto leg = ThroughGaps(w, { { 0.0f, 0.0f, 0.0f } });
    auto counted = [&](WbVec const& p, WbVec const& q, std::vector<WbVec>& piece) {
        bool const ok = leg(p, q, piece);
        planned += ok ? 1 : 0;
        return ok;
    };
    auto accept = Accepting(w, SLAB, RADIUS);
    auto judging = [&](std::vector<WbVec> const& way) {
        ++judged;
        return accept(way);
    };
    std::vector<WbVec> out;
    Check(!Door::Around(SLAB, a, b, PAD, counted, judging, out), "a doorway's door has no way around it");
    Check(planned >= 6 && judged == 2, "every leg is planned (back through the doorway), and both ways are refused by Accepts");
    Check(out.empty(), "and nothing is handed back");
}

// The same doorway with a door whose model the line test misses (bars, gaps
// at body height): the geometric guard refuses the way back through the
// doorway, since it runs through the door's own box. Without the guard the
// line test alone would have let it through.
static void GappyDoorInADoorway()
{
    World w;
    w.shut = { { SLAB, true } };
    w.walls = { { 0.0f, -30.0f, 0.0f, -1.0f }, { 0.0f, 1.0f, 0.0f, 30.0f } };
    WbVec const a{ -5.0f, 0.0f, 0.0f }, b{ 5.0f, 0.0f, 0.0f };
    auto leg = ThroughGaps(w, { { 0.0f, 0.0f, 0.0f } });
    std::vector<WbVec> out;
    auto lineOnly = [&](std::vector<WbVec> const& way) {
        auto t = LineTest(w);
        return t(way, true) && t(Door::Offset(way, RADIUS), false) && t(Door::Offset(way, -RADIUS), false);
    };
    Check(Door::Around(SLAB, a, b, PAD, leg, lineOnly, out), "the line test alone misses a gappy door's model");
    out.clear();
    Check(!Door::Around(SLAB, a, b, PAD, leg, Accepting(w, SLAB, RADIUS), out), "the guard refuses a way through the door's own box");
    // A body already inside the box walks out of it.
    std::vector<WbVec> const out_of_box{ { 0.0f, 0.5f, 0.0f }, { -3.0f, 0.5f, 0.0f } };
    Check(Door::Accepts(out_of_box, SLAB, 0.0f, RADIUS, LineTest(w)), "a way that starts inside the box and leaves it is not refused by the guard");
    std::vector<WbVec> const back_in{ { -3.0f, 3.0f, 0.0f }, { -3.0f, 0.0f, 0.0f }, { 3.0f, 0.0f, 0.0f } };
    Check(!Door::Accepts(back_in, SLAB, 0.0f, RADIUS, LineTest(w)), "one that starts outside and enters it is");
}

// A door narrower than its doorway, a gap of 0.3y between its edge and the
// wall: the middle line of a way round can thread the gap, the body cannot.
// The way does not enter the door's box, so only the side lines refuse it.
static void GapNarrowerThanTheBody()
{
    World w;
    Door::Box const slab{ -0.25f, -1.6f, 0.25f, 1.2f };
    w.shut = { { slab } };
    w.walls = { { 0.0f, -30.0f, 0.0f, -1.5f }, { 0.0f, 1.5f, 0.0f, 30.0f } };
    WbVec const a{ -5.0f, 0.0f, 0.0f }, b{ 5.0f, 0.0f, 0.0f };
    auto leg = ThroughGaps(w, { { 0.0f, 1.35f, 0.0f } });
    std::vector<WbVec> out;
    auto middleOnly = [&](std::vector<WbVec> const& way) { return LineTest(w)(way, true); };
    Check(Door::Around(slab, a, b, PAD, leg, middleOnly, out), "the middle line alone threads the gap beside the door");
    out.clear();
    Check(!Door::Around(slab, a, b, PAD, leg, Accepting(w, slab, RADIUS), out), "Accepts tests the body's sides: no way round");
}

// A side line that starts inside a model, the middle line clear of it and of
// the door's box: the core's exemption for a body leaving a model would pass
// that side's first segment, so the sides are tested without it.
static void SideStartingInsideAModel()
{
    World w;
    Door::Box const post{ -1.0f, 0.1f, 1.0f, 2.0f };
    w.shut = { { post } };
    // The body walks west along y = -0.2, 0.3y south of the post: its left
    // side (north, 0.4y out) starts inside the post and leaves it.
    std::vector<WbVec> const way{ { 0.5f, -0.2f, 0.0f }, { -4.0f, -0.2f, 0.0f } };
    std::vector<WbVec> const right = Door::Offset(way, -RADIUS);
    Check(!right.empty() && Door::Inside(post, right.front(), 0.0f), "the way's right side, westward the north one, starts inside the post");
    auto t = LineTest(w);
    Check(t(way, true), "the middle line is clear");
    Check(t(right, true), "with the leaving exemption that side would pass (the stub models it)");
    Check(!Door::Accepts(way, post, 0.0f, RADIUS, t), "Accepts tests the sides without it, and refuses the way");
}

// A doorway door with another opening in the same wall 20y along, and a
// planner that, finding the doorway barred to it, goes through the far one:
// the way that makes is far longer than a way round the door, and is given
// up on its length before it is ever judged.
static void DoorwayWithAnotherOpeningFarAlong()
{
    World w;
    w.shut = { { SLAB } };
    w.walls = { { 0.0f, -30.0f, 0.0f, -1.0f }, { 0.0f, 1.0f, 0.0f, 20.0f }, { 0.0f, 22.0f, 0.0f, 40.0f } };
    World planner = w;
    planner.walls.push_back({ 0.0f, -1.5f, 0.0f, 1.5f }); // the doorway, barred to this planner
    WbVec const a{ -5.0f, 0.0f, 0.0f }, b{ 5.0f, 0.0f, 0.0f };
    int planned = 0, judged = 0;
    auto leg = ThroughGaps(planner, { { 0.0f, 21.0f, 0.0f } });
    auto counted = [&](WbVec const& p, WbVec const& q, std::vector<WbVec>& piece) {
        bool const ok = leg(p, q, piece);
        planned += ok ? 1 : 0;
        return ok;
    };
    auto judging = [&](std::vector<WbVec> const&) {
        ++judged;
        return true;
    };
    std::vector<WbVec> out;
    Check(!Door::Around(SLAB, a, b, PAD, counted, judging, out), "another opening 20y along the wall is no way around this door");
    Check(planned > 0 && judged == 0, "the planner went through the far opening, and the length limit gave both sides up before any was judged");
}

// The way round runs into a second shut door on one side and a wall on the
// other: refused, and the route stops at the first as before. Without the
// wall the open side is taken.
static void SecondDoorOnTheWay()
{
    World w;
    Door::Box const second{ -3.0f, 2.0f, 3.0f, 3.5f };
    w.shut = { { BLOCK }, { second } };
    w.walls = { { -10.0f, -2.0f, 10.0f, -2.0f } };
    WbVec const a{ -6.0f, 0.5f, 0.0f }, b{ 6.0f, 0.5f, 0.0f };
    std::vector<WbVec> out;
    Check(!Door::Around(BLOCK, a, b, PAD, Straight(w), Accepting(w, BLOCK, RADIUS), out),
        "a way round that crosses another shut door is refused, and the other side is walled");
    w.walls.clear();
    bool const ok = Door::Around(BLOCK, a, b, PAD, Straight(w), Accepting(w, BLOCK, RADIUS), out);
    bool south = ok && out.size() == 6;
    for (size_t i = 2; south && i + 2 < out.size(); ++i)
        south = south && out[i].y < -1.5f;
    Check(south, "with the wall gone, the side clear of the second door is taken");
}

// A side is given up as soon as its walk so far passes the limit: the legs
// after that are never planned.
static void LongWayGivenUpEarly()
{
    World w;
    w.shut = { { BLOCK } };
    WbVec const a{ -6.0f, 0.0f, 0.0f }, b{ 6.0f, 0.0f, 0.0f };
    int legs = 0;
    auto wander = [&](WbVec const& p, WbVec const& q, std::vector<WbVec>& piece) {
        ++legs;
        piece = { p, { (p.x + q.x) / 2.0f, (p.y + q.y) / 2.0f + (q.y > 0.0f ? 15.0f : -15.0f), 0.0f }, q };
        return true;
    };
    std::vector<WbVec> out;
    Check(!Door::Around(BLOCK, a, b, PAD, wander, Accepting(w, BLOCK, RADIUS), out), "a way round far longer than the block is not taken");
    Check(legs == 2, "each side gave up after its first, overlong leg");
}

// A body standing against the block, inside the grown box: still walks round.
static void StartingBesideTheBlock()
{
    World w;
    w.shut = { { BLOCK } };
    WbVec const a{ -2.0f, 0.2f, 0.0f }, b{ 5.0f, 0.0f, 0.0f };
    std::vector<WbVec> out;
    Check(Door::Around(BLOCK, a, b, PAD, Straight(w), Accepting(w, BLOCK, RADIUS), out), "a body beside the block walks round it");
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

// The geometric guard's reading of a box against a line at mid-body.
static void Boxes()
{
    Door::Box const box{ 0.0f, 0.0f, 2.0f, 2.0f, 10.0f, 13.0f };
    Check(Door::Enters(box, { -1.0f, 1.0f, 9.5f }, { 3.0f, 1.0f, 9.5f }, 1.0f), "a line at mid-body through the box enters it");
    Check(!Door::Enters(box, { -1.0f, 1.0f, 5.0f }, { 3.0f, 1.0f, 5.0f }, 1.0f), "under it does not");
    Check(!Door::Enters(box, { -1.0f, 3.0f, 9.5f }, { 3.0f, 3.0f, 9.5f }, 1.0f), "beside it does not");
    Check(!Door::Enters(box, { -1.0f, 1.0f, 9.5f }, { -0.5f, 1.0f, 9.5f }, 1.0f), "short of it does not");
    Check(Door::Inside(box, { 1.0f, 1.0f, 10.0f }, 1.0f) && !Door::Inside(box, { 1.0f, 1.0f, 13.0f }, 1.0f), "inside is in all three axes");
}

// Splicing a way round into a route, before a walk and during one.
static void Splices()
{
    WbVec const A{ 0, 0, 0 }, B{ 10, 0, 0 }, C{ 20, 0, 0 }, D{ 30, 0, 0 }, W1{ 12, 3, 0 }, W2{ 18, 3, 0 }, H{ 4, 0, 0 };
    {
        std::vector<WbVec> pts{ A, B, C, D };
        std::vector<uint8_t> swim{ 0, 0, 1 };
        Door::Splice(pts, swim, 1, { B, W1, W2, C });
        Check(pts.size() == 6 && Near(pts[2].x, 12.0f) && Near(pts[3].x, 18.0f) && Near(pts[4].x, 20.0f) && Near(pts[5].x, 30.0f),
            "the way's corners take the segment's place");
        Check(swim == std::vector<uint8_t>({ 0, 0, 0, 0, 1 }), "each new segment walks, and the swim line after it keeps its place");
    }
    {
        std::vector<WbVec> pts{ A, B, C };
        std::vector<uint8_t> swim;
        Door::Splice(pts, swim, 0, { A, W1, B });
        Check(pts.size() == 4 && swim.empty(), "a route that walks throughout keeps no swim marks");
    }
    {
        std::vector<WbVec> pts{ A, B, C };
        std::vector<uint8_t> swim{ 0, 0 };
        Door::SpliceWalk(pts, swim, 0, { H, W1, B });
        Check(pts.size() == 5 && Near(pts[1].x, 4.0f) && Near(pts[2].x, 12.0f) && Near(pts[3].x, 10.0f) && Near(pts[4].x, 20.0f),
            "during a walk the segment ends where the body is, then the way round, then its end");
        Check(swim.size() == 4, "one mark a segment still");
    }
}

static void Tries()
{
    std::vector<uint64_t> tried;
    Check(Door::MayTry(tried, 7) && !Door::MayTry(tried, 7), "each door once");
    Check(Door::MayTry(tried, 8) && Door::MayTry(tried, 9) && Door::MayTry(tried, 10) && !Door::MayTry(tried, 11),
        "at most AROUND_MAX on one route");
}

// Door::RouteAround over a straight route through blocks on open floor.
struct Blocks
{
    World w;
    std::vector<Door::Box> boxes;
    bool spent{false};
    int ways{0};

    explicit Blocks(int blocks)
    {
        for (int i = 0; i < blocks; ++i)
        {
            float const cx = 10.0f + 10.0f * float(i);
            boxes.push_back({ cx - 1.5f, -1.5f, cx + 1.5f, 1.5f });
            w.shut.push_back({ boxes.back() });
        }
    }

    bool Run(std::vector<WbVec>& pts, std::vector<uint8_t>& swim, Door::Stop& stop, uint32_t* around, bool badWay = false)
    {
        return Door::RouteAround(pts, swim, stop, around,
            [&](std::vector<WbVec> const& route, Door::Stop& st) {
                for (size_t i = 0; i + 1 < route.size(); ++i)
                    for (size_t k = 0; k < boxes.size(); ++k)
                        if (Door::Enters(boxes[k], route[i], route[i + 1], 0.0f))
                        {
                            st.seg = i;
                            st.id = k;
                            return true;
                        }
                return false;
            },
            [&](Door::Stop const& st, WbVec const& a, WbVec const& b, std::vector<WbVec>& way) {
                ++ways;
                if (badWay)
                {
                    way = { a, b }; // a "way" that still runs through the door
                    return true;
                }
                return Door::Around(boxes[st.id], a, b, PAD, Straight(w), Accepting(w, boxes[st.id], RADIUS), way);
            },
            [&] { return spent; });
    }
};

static void RouteAroundBlocks()
{
    {
        Blocks r(2);
        std::vector<WbVec> pts{ { 0, 0.2f, 0 }, { 30, 0.2f, 0 } };
        std::vector<uint8_t> swim;
        Door::Stop stop;
        uint32_t around = 0;
        Check(!r.Run(pts, swim, stop, &around) && around == 2, "two blocks on the route: both walked round");
        Check(LineTest(r.w)(pts, true), "and the route passes the door test whole");
    }
    {
        Blocks r(5);
        std::vector<WbVec> pts{ { 0, 0.2f, 0 }, { 60, 0.2f, 0 } };
        std::vector<uint8_t> swim;
        Door::Stop stop;
        uint32_t around = 0;
        Check(r.Run(pts, swim, stop, &around) && around == 4 && stop.id == 4, "the fifth stops the route");
    }
    {
        Blocks r(1);
        std::vector<WbVec> pts{ { 0, 0.2f, 0 }, { 20, 0.2f, 0 } };
        std::vector<uint8_t> swim;
        Door::Stop stop;
        uint32_t around = 0;
        Check(r.Run(pts, swim, stop, &around, true) && around == 1 && r.ways == 1, "a door met again after its way round stops the route, tried once");
    }
    {
        Blocks r(1);
        std::vector<WbVec> pts{ { 0, 0.2f, 0 }, { 20, 0.2f, 0 } };
        std::vector<uint8_t> swim{ 1 };
        Door::Stop stop;
        uint32_t around = 0;
        Check(r.Run(pts, swim, stop, &around) && around == 0 && r.ways == 0, "a door on a swim line is not walked round");
    }
    {
        Blocks r(1);
        r.spent = true;
        std::vector<WbVec> pts{ { 0, 0.2f, 0 }, { 20, 0.2f, 0 } };
        std::vector<uint8_t> swim;
        Door::Stop stop;
        uint32_t around = 0;
        Check(r.Run(pts, swim, stop, &around) && r.ways == 0, "with the caller's time spent, the door stops the route unsearched");
    }
}

int main()
{
    IceBlockInTheOpen();
    ShorterSideFirst();
    DoorInADoorway();
    GappyDoorInADoorway();
    GapNarrowerThanTheBody();
    SideStartingInsideAModel();
    DoorwayWithAnotherOpeningFarAlong();
    SecondDoorOnTheWay();
    LongWayGivenUpEarly();
    StartingBesideTheBlock();
    Sides();
    Offsets();
    Boxes();
    Splices();
    Tries();
    RouteAroundBlocks();
    if (failures == 0)
        std::printf("ok\n");
    return failures;
}
