/*
 * This file is part of mod-wrathbench, an AzerothCore module.
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 Mark Beukers
 * Licensed under the MIT License; see LICENSE in the module's root.
 */

// The way around a shut door-type object a walked route runs into
// (PROTOCOL.md, `path_incomplete`), as arithmetic with no core type in it, so
// it can be compiled and run without an AzerothCore tree (module/test/door.cpp).
// The module hands in the box the core keeps around the object's model, a
// planner for one leg over the mesh, and the door test for a route; this file
// only picks the ways to try and keeps the first that both pass.
//
// Not every object the core types a door stands in a doorway: a boss's ice
// block, summoned on a frozen player for the raid to hide behind, is one too
// (type 0, held shut with its collision on), standing in the open. The mesh
// is built without game objects, so it routes straight through such a block,
// and the door test then refused the route as if a doorway were shut. A
// client's character walks around it. So a route a shut door-type object
// stops is first tried around the object's box, one side and then the other,
// each leg planned over the mesh, and the way is taken only when the door
// test passes it whole, along its middle and along both of the body's sides.
// A door shut across a doorway has no way around: the mesh, which has no
// door, plans the leg from one of its sides to the other back through the
// doorway, the door test refuses that, and the route ends short of the door
// as before. Every way taken has passed the door test; nothing here relaxes it.

#ifndef MOD_WRATHBENCH_WBDOOR_H
#define MOD_WRATHBENCH_WBDOOR_H

#include "WbRoute.h" // WbVec

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <vector>

namespace WrathBench
{
    namespace Door
    {
        // The object's model bounds (the world-space box the core's dynamic
        // tree holds it by, GameObjectModel::GetBounds). The ways round are
        // picked across the ground; the height bounds the geometric guard
        // (Enters), which tests a line at mid-body as the door test does.
        struct Box
        {
            float lowX{0}, lowY{0}, highX{0}, highY{0};
            float lowZ{-1e9f}, highZ{1e9f};
        };

        // The way around keeps the body this far clear of the box, past its
        // own radius (the module adds the character's bounding radius): a
        // body brushing a corner would be stopped by it.
        inline constexpr float AROUND_CLEARANCE = 0.5f;
        // A way around may run this much longer than the straight segment it
        // replaces, past the grown box's width and depth (a walk around a box
        // from one face to the opposite one is at most that much longer): the
        // mesh's legs bend round what stands near. Longer is another way to
        // the end, not a way around the object, and is not taken.
        inline constexpr float AROUND_SLACK = 5.0f;
        // At most this many objects are walked around on one route (or one
        // walk), each once; the next stops it short, as a door does.
        inline constexpr uint32_t AROUND_MAX = 4;

        inline float Length(std::vector<WbVec> const& pts)
        {
            float len = 0.0f;
            for (size_t i = 0; i + 1 < pts.size(); ++i)
            {
                float const dx = pts[i + 1].x - pts[i].x, dy = pts[i + 1].y - pts[i].y, dz = pts[i + 1].z - pts[i].z;
                len += std::sqrt(dx * dx + dy * dy + dz * dz);
            }
            return len;
        }

        // The two ways around `box` grown by `pad` on a walk from a to b:
        // each the grown box's corners on one side of the line through a and
        // b, in the order the walk meets them, at the segment's own height
        // where each lies along it. The corners on one side of a line through
        // a convex box run round its edge in one piece: counter-clockwise on
        // the right of the walk, clockwise on its left. The way with the
        // shorter walk from a to b comes first. A line that misses the grown
        // box has no corner run on either side and no way is offered: the
        // model inside it cannot stand across that line.
        inline std::vector<std::vector<WbVec>> Sides(Box const& box, WbVec const& a, WbVec const& b, float pad)
        {
            std::vector<std::vector<WbVec>> ways;
            float const dx = b.x - a.x, dy = b.y - a.y;
            float const len2 = dx * dx + dy * dy;
            if (!(len2 > 1e-8f))
                return ways;
            // Counter-clockwise from the low corner.
            std::array<WbVec, 4> c{ {
                { box.lowX - pad, box.lowY - pad, 0.0f },
                { box.highX + pad, box.lowY - pad, 0.0f },
                { box.highX + pad, box.highY + pad, 0.0f },
                { box.lowX - pad, box.highY + pad, 0.0f },
            } };
            std::array<bool, 4> left{};
            for (size_t k = 0; k < 4; ++k)
            {
                float const t = std::clamp(((c[k].x - a.x) * dx + (c[k].y - a.y) * dy) / len2, 0.0f, 1.0f);
                c[k].z = a.z + (b.z - a.z) * t;
                left[k] = dx * (c[k].y - a.y) - dy * (c[k].x - a.x) > 0.0f;
            }
            auto chain = [&](bool onLeft) {
                std::vector<WbVec> out;
                // The run's first corner: on the side, with the corner before
                // it (in the walking order) off it.
                int const step = onLeft ? -1 : 1;
                int first = -1;
                for (int k = 0; k < 4; ++k)
                    if (left[k] == onLeft && left[(k - step + 4) % 4] != onLeft)
                        first = k;
                if (first < 0)
                    return out; // all four on one side: the line misses the grown box
                for (int i = 0, k = first; i < 4 && left[k] == onLeft; ++i, k = (k + step + 4) % 4)
                    out.push_back(c[k]);
                return out;
            };
            auto walk = [&](std::vector<WbVec> const& way) {
                std::vector<WbVec> pts{ a };
                pts.insert(pts.end(), way.begin(), way.end());
                pts.push_back(b);
                return Length(pts);
            };
            std::vector<WbVec> right = chain(false), lefts = chain(true);
            if (!right.empty())
                ways.push_back(std::move(right));
            if (!lefts.empty())
                ways.push_back(std::move(lefts));
            if (ways.size() == 2 && walk(ways[1]) < walk(ways[0]))
                std::swap(ways[0], ways[1]);
            return ways;
        }

        // The line `by` yards to the left of `route` (to its right when
        // negative), across the ground: each segment moved sideways by its
        // own normal, joined end to start where the route turns. The door
        // test is one line at mid-body, and a way round heads for a door's
        // edge on purpose, so the module tests the way's two sides as well:
        // a gap between a door's edge and a wall that the middle line threads
        // and the body does not fit through is no way. Segments of no length
        // across the ground are left out.
        inline std::vector<WbVec> Offset(std::vector<WbVec> const& route, float by)
        {
            std::vector<WbVec> out;
            for (size_t i = 0; i + 1 < route.size(); ++i)
            {
                WbVec const& p = route[i];
                WbVec const& q = route[i + 1];
                float const dx = q.x - p.x, dy = q.y - p.y;
                float const len = std::sqrt(dx * dx + dy * dy);
                if (!(len > 1e-4f))
                    continue;
                float const nx = -dy / len * by, ny = dx / len * by;
                out.push_back({ p.x + nx, p.y + ny, p.z });
                out.push_back({ q.x + nx, q.y + ny, q.z });
            }
            return out;
        }

        // Whether `p`, `lift` over its feet, lies in `box`.
        inline bool Inside(Box const& box, WbVec const& p, float lift)
        {
            float const z = p.z + lift;
            return p.x > box.lowX && p.x < box.highX && p.y > box.lowY && p.y < box.highY && z > box.lowZ && z < box.highZ;
        }

        // Whether the line p to q, `lift` over it, runs through `box` (the
        // core's own reading of a door's bounds against a line,
        // DoorBoundsCrossed, clipped here so it can be tested).
        inline bool Enters(Box const& box, WbVec const& p, WbVec const& q, float lift)
        {
            float t0 = 0.0f, t1 = 1.0f;
            float const from[3] = { p.x, p.y, p.z + lift };
            float const d[3] = { q.x - p.x, q.y - p.y, q.z - p.z };
            float const lo[3] = { box.lowX, box.lowY, box.lowZ };
            float const hi[3] = { box.highX, box.highY, box.highZ };
            for (int k = 0; k < 3; ++k)
            {
                if (std::fabs(d[k]) < 1e-9f)
                {
                    if (from[k] <= lo[k] || from[k] >= hi[k])
                        return false;
                    continue;
                }
                float a = (lo[k] - from[k]) / d[k], b = (hi[k] - from[k]) / d[k];
                if (a > b)
                    std::swap(a, b);
                t0 = std::max(t0, a);
                t1 = std::min(t1, b);
                if (t1 - t0 <= 1e-5f)
                    return false;
            }
            return true;
        }

        // Whether a way round a door is taken (`own` the door's own box, not
        // grown). Three tests, each of which only ever refuses:
        //  - geometry: no segment runs through `own`, `lift` over the route,
        //    but the first few while they start inside it (a body inside the
        //    box walks out). A way round never needs to enter it, and a leg
        //    back through a doorway always does, so a door whose model the
        //    line test misses (bars, gaps at body height) is still refused;
        //  - the door test along the middle, `line(way, true)`, as every
        //    route is judged (a body leaving a model it is inside is let out);
        //  - the door test along both of the body's sides, `radius` out
        //    (Offset), `line(side, false)`: with no such exemption, so a side
        //    that starts inside a model is stopped by it.
        template <class Line>
        bool Accepts(std::vector<WbVec> const& way, Box const& own, float lift, float radius, Line&& line)
        {
            size_t i = 0;
            while (i + 1 < way.size() && Inside(own, way[i], lift))
                ++i;
            for (; i + 1 < way.size(); ++i)
                if (Enters(own, way[i], way[i + 1], lift))
                    return false;
            return line(way, true) && line(Offset(way, radius), false) && line(Offset(way, -radius), false);
        }

        // Where the segment a to b runs through `box` grown by `pad`, across
        // the ground, as fractions of it (`in` at 0 when a is inside, `out`
        // at 1 when b is); false when it does not.
        inline bool Crossing(Box const& box, WbVec const& a, WbVec const& b, float pad, float* in, float* out)
        {
            float t0 = 0.0f, t1 = 1.0f;
            float const from[2] = { a.x, a.y };
            float const d[2] = { b.x - a.x, b.y - a.y };
            float const lo[2] = { box.lowX - pad, box.lowY - pad };
            float const hi[2] = { box.highX + pad, box.highY + pad };
            for (int k = 0; k < 2; ++k)
            {
                if (std::fabs(d[k]) < 1e-9f)
                {
                    if (from[k] <= lo[k] || from[k] >= hi[k])
                        return false;
                    continue;
                }
                float u = (lo[k] - from[k]) / d[k], v = (hi[k] - from[k]) / d[k];
                if (u > v)
                    std::swap(u, v);
                t0 = std::max(t0, u);
                t1 = std::min(t1, v);
                if (t1 <= t0)
                    return false;
            }
            *in = t0;
            *out = t1;
            return true;
        }

        inline WbVec Along(WbVec const& a, WbVec const& b, float t)
        {
            return { a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t };
        }

        // A way from a to b around `box` grown by `pad`, into `out` (a first,
        // b last), or false when neither side has one. The way keeps to the
        // segment up to where it meets the grown box and from where it leaves
        // it, and goes round the box between: from the point it meets it,
        // each side's corners are walked to in turn and then the point it
        // leaves it (or b, when b is inside), each leg planned by
        // `leg(from, to, piece)`: the walk from `from` to `to` (or to the
        // walkable point the planner settles `to` on) into `piece`, `from`
        // first and at least one point past it, false when there is none (a
        // piece that does not hold that is no leg). A side is given up as
        // soon as its walk so far is longer than the straight segment by
        // more than the grown box's width and depth and AROUND_SLACK, and
        // taken when every leg is planned within that and `clear(way)` passes
        // the way from a to where it leaves the box (Accepts, the door test,
        // which this file never replaces), so no way it takes runs through a
        // shut door. The rest of the segment past the box is the mesh's own,
        // judged with the whole route after the splice (RouteAround), where a
        // second object on it is walked round in turn.
        template <class Leg, class Clear>
        bool Around(Box const& box, WbVec const& a, WbVec const& b, float pad, Leg&& leg, Clear&& clear, std::vector<WbVec>& out)
        {
            float tIn = 0.0f, tOut = 1.0f;
            if (!Crossing(box, a, b, pad, &tIn, &tOut))
                return false;
            WbVec const enter = Along(a, b, tIn), leave = Along(a, b, tOut);
            bool const past = tOut < 1.0f;
            float const straight = Length({ a, b });
            float const limit = straight + (box.highX - box.lowX + 2.0f * pad) + (box.highY - box.lowY + 2.0f * pad) + AROUND_SLACK;
            for (std::vector<WbVec> way : Sides(box, a, b, pad))
            {
                way.push_back(leave);
                std::vector<WbVec> route{ a };
                if (tIn > 0.0f)
                    route.push_back(enter);
                std::vector<WbVec> piece;
                float walked = Length(route) + (past ? Length({ leave, b }) : 0.0f);
                bool planned = true;
                for (WbVec const& to : way)
                {
                    piece.clear();
                    if (!leg(route.back(), to, piece) || piece.size() < 2)
                    {
                        planned = false;
                        break;
                    }
                    walked += Length(piece);
                    route.insert(route.end(), piece.begin() + 1, piece.end());
                    if (walked > limit)
                    {
                        planned = false;
                        break;
                    }
                }
                if (!planned)
                    continue;
                // The segment goes on from where it leaves the box itself.
                route.back() = leave;
                if (!clear(route))
                    continue;
                if (past)
                    route.push_back(b);
                out = std::move(route);
                return true;
            }
            return false;
        }

        // Whether the door `id` may be tried round, given the ones `tried`
        // already on this route or walk: at most AROUND_MAX, each once. A
        // door tried is added.
        inline bool MayTry(std::vector<uint64_t>& tried, uint64_t id)
        {
            if (tried.size() >= AROUND_MAX || std::find(tried.begin(), tried.end(), id) != tried.end())
                return false;
            tried.push_back(id);
            return true;
        }

        // A way round (`way`, a..b of segment `seg`) put in a route in place
        // of that segment; `swimSegs` (one a segment, possibly shorter than
        // the route: the rest walk) takes a walk for each new segment where it
        // covers `seg`. A way round is never taken on a swim line.
        inline void Splice(std::vector<WbVec>& pts, std::vector<uint8_t>& swimSegs, size_t seg, std::vector<WbVec> const& way)
        {
            if (way.size() < 2 || seg + 1 >= pts.size())
                return;
            pts.insert(pts.begin() + seg + 1, way.begin() + 1, way.end() - 1);
            if (seg < swimSegs.size())
                swimSegs.insert(swimSegs.begin() + seg + 1, way.size() - 2, uint8_t(0));
        }

        // The same during a walk, the body at `way.front()` on segment `seg`:
        // that segment now ends where the body is, and the way's corners and
        // then the segment's end follow, so the walker, at the end of the
        // shortened segment, goes on round on its next step.
        inline void SpliceWalk(std::vector<WbVec>& pts, std::vector<uint8_t>& swimSegs, size_t seg, std::vector<WbVec> const& way)
        {
            if (way.size() < 2 || seg + 1 >= pts.size())
                return;
            pts.insert(pts.begin() + seg + 1, way.begin(), way.end() - 1);
            if (seg < swimSegs.size())
                swimSegs.insert(swimSegs.begin() + seg + 1, way.size() - 1, uint8_t(0));
        }

        // Where a shut door stops a route: the segment it stands across and
        // the door.
        struct Stop
        {
            size_t seg{0};
            uint64_t id{0};
        };

        // The first shut door on a route that the route cannot be taken
        // round, into `stop`; false when none stands across it.
        // `firstShut(pts, stop)` is the door test over the whole route;
        // `wayRound(stop, a, b, way)` the way round that door from a to b
        // (Around); `spent()` whether the caller's time is up. Each way found
        // is spliced in (Splice) and the route judged again from the start. A
        // door on a swim line, one tried before (MayTry), one past
        // AROUND_MAX, one met with the time spent, or one with no way round
        // stops the route. `around` counts the ways spliced.
        template <class FirstShut, class WayRound, class Spent>
        bool RouteAround(std::vector<WbVec>& pts, std::vector<uint8_t>& swimSegs, Stop& stop, uint32_t* around,
            FirstShut&& firstShut, WayRound&& wayRound, Spent&& spent)
        {
            *around = 0;
            std::vector<uint64_t> tried;
            for (;;)
            {
                if (!firstShut(pts, stop))
                    return false;
                if (stop.seg + 1 >= pts.size())
                    return true;
                bool const swimLine = stop.seg < swimSegs.size() && swimSegs[stop.seg] != 0;
                if (swimLine || spent() || !MayTry(tried, stop.id))
                    return true;
                std::vector<WbVec> way;
                if (!wayRound(stop, pts[stop.seg], pts[stop.seg + 1], way) || way.size() < 2)
                    return true;
                Splice(pts, swimSegs, stop.seg, way);
                ++*around;
            }
        }
    }
}

#endif // MOD_WRATHBENCH_WBDOOR_H
