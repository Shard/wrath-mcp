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
        // The object's model bounds across the ground (the world-space box
        // the core's dynamic tree holds it by, GameObjectModel::GetBounds).
        struct Box
        {
            float lowX{0}, lowY{0}, highX{0}, highY{0};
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
        // At most this many objects are walked around on one route; the next
        // stops it short, as a door does.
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

        // A way from a to b around `box` grown by `pad`, into `out` (a first,
        // b last), or false when neither side has one. Each side's corners
        // are walked to in turn and then b, each leg planned by
        // `leg(from, to, piece)`: the walk from `from` to `to` (or to the
        // walkable point the planner settles `to` on) into `piece`, its first
        // point `from`, false when there is none. A side is taken when every
        // leg is planned, the whole is no longer than the straight segment by
        // more than the grown box's width and depth and AROUND_SLACK, and
        // `clear(route)` passes it: the door test, which this file never
        // replaces, so no way it takes runs through a shut door.
        template <class Leg, class Clear>
        bool Around(Box const& box, WbVec const& a, WbVec const& b, float pad, Leg&& leg, Clear&& clear, std::vector<WbVec>& out)
        {
            float const straight = Length({ a, b });
            float const limit = straight + (box.highX - box.lowX + 2.0f * pad) + (box.highY - box.lowY + 2.0f * pad) + AROUND_SLACK;
            for (std::vector<WbVec> way : Sides(box, a, b, pad))
            {
                way.push_back(b);
                std::vector<WbVec> route{ a };
                std::vector<WbVec> piece;
                bool planned = true;
                for (WbVec const& to : way)
                {
                    piece.clear();
                    if (!leg(route.back(), to, piece) || piece.size() < 2)
                    {
                        planned = false;
                        break;
                    }
                    route.insert(route.end(), piece.begin() + 1, piece.end());
                }
                if (!planned)
                    continue;
                // The rest of the route goes on from b itself.
                route.back() = b;
                if (Length(route) > limit || !clear(route))
                    continue;
                out = std::move(route);
                return true;
            }
            return false;
        }
    }
}

#endif // MOD_WRATHBENCH_WBDOOR_H
