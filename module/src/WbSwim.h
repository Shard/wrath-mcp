/*
 * This file is part of mod-wrathbench, an AzerothCore module.
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 Mark Beukers
 * Licensed under the MIT License; see LICENSE in the module's root.
 */

// Swimming through open water (PROTOCOL.md, move_to "Swimming"), as
// arithmetic with no core type in it: whether a body at a z swims in the
// liquid the server reads there, whether a point lies under the surface a
// surface swimmer is held at, which legs a ground move through water takes,
// and how far a straight swim line is clear. The module reads the world (the
// server's liquid query, its line of sight) and hands the numbers in; this
// file only judges them, so it compiles and runs without an AzerothCore tree
// (module/test/swim.cpp).

#ifndef MOD_WRATHBENCH_WBSWIM_H
#define MOD_WRATHBENCH_WBSWIM_H

#include "WbRoute.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>

namespace WrathBench
{
    namespace Swim
    {
        // The pinned core's numbers. A unit swims once the water over its
        // feet is deeper than 75% of its collision height
        // (Unit::ProcessTerrainStatusUpdate, "exact mirror of client
        // logic"); a surface swimmer is held a margin past that under the
        // surface, a quarter of its height clear of the breath timer, which
        // runs once the water is deeper than the whole height
        // (LIQUID_MAP_UNDER_WATER).
        inline constexpr float DEPTH_FRACTION = 0.75f;
        inline constexpr float DEPTH_MARGIN = 0.05f;
        // A point lower than the surface hold by more than this is under the
        // surface: a request for it asks to dive, and a body there swims up
        // before it can walk anywhere. One yard, so a z read off a surface
        // swimmer (the hold, give or take the float) is not a dive.
        inline constexpr float BELOW_MARGIN = 1.0f;
        // A body this far under the liquid's own bed is in the bed: the
        // server's grid liquid read answers for a z down to 0.2y under the
        // ground, and a straight line's samples land between the module's
        // own points.
        inline constexpr float BED_TOLERANCE = 0.5f;
        // How finely a straight swim line is judged: one liquid read and
        // one line-of-sight query per this many yards, as a flown line is.
        inline constexpr float SAMPLE_YARDS = 4.0f;
        // The bed of water over a hole in the terrain, which the server's
        // grid read gives none: bottomless to the swim test, so only line of
        // sight stops a line there.
        inline constexpr float NO_BED = -std::numeric_limits<float>::infinity();

        // The server's liquid read at a point (Map::GetLiquidData): `valid`
        // when it found liquid with its surface (`level`) over its bed
        // (`bed`, the ground or a WMO floor under it, or NO_BED over a hole
        // in the terrain). Nothing else of the read is judged.
        struct Liquid
        {
            bool valid{false};
            float level{0.0f};
            float bed{0.0f};
        };

        // How far under the surface a surface swimmer of collision height
        // `height` is held.
        inline float HoldDepth(float height)
        {
            return height * DEPTH_FRACTION + DEPTH_MARGIN;
        }

        // The water is deep enough to swim in: its surface over its bed by
        // more than the hold.
        inline bool Deep(Liquid const& l, float height)
        {
            return l.valid && l.level - l.bed > HoldDepth(height);
        }

        // Where a surface swimmer's body is: the hold under the surface,
        // never under the bed.
        inline float HoldZ(Liquid const& l, float height)
        {
            return std::max(l.bed, l.level - HoldDepth(height));
        }

        // A body at `z` swims: the core's own test, the water over its feet
        // deeper than 75% of its height, and the feet not in the bed.
        inline bool Swims(Liquid const& l, float z, float height)
        {
            return l.valid && l.level - z > height * DEPTH_FRACTION && z >= l.bed - BED_TOLERANCE;
        }

        // A point under the surface: a body there swims, lower than a
        // surface swimmer is held by more than BELOW_MARGIN.
        inline bool Below(Liquid const& l, float z, float height)
        {
            return Swims(l, z, height) && z < l.level - HoldDepth(height) - BELOW_MARGIN;
        }

        // A swim line's pitch, as a client points its swimmer: the line's
        // own slope, up positive, within the client's +-90 degrees.
        inline float Pitch(WbVec const& a, WbVec const& b)
        {
            float const across = std::sqrt((b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y));
            float const half = 1.5707963f;
            return std::clamp(std::atan2(b.z - a.z, across), -half, half);
        }

        // What a ground move knows of the water before it plans: whether the
        // body swims where it is and is under the surface there, and whether
        // the point asked for is under the surface, or in water a swimmer
        // could swim to at all.
        struct Facts
        {
            bool startSwims{false};
            bool startBelow{false};
            bool targetBelow{false};
            bool targetSwims{false};
        };

        // The legs a ground move through water tries. Nothing (`water`
        // false) when neither end is under the surface: the mesh's route,
        // swum at the surface where it crosses water, as before. Otherwise,
        // in order:
        //  - `direct`: one straight swim line from where the body is, when it
        //    swims and the point asked for is in water too;
        //  - else the mesh's route between two surface points, with the
        //    straight swim up to the surface over the start before it when
        //    the body is under the surface (`ascend`), and the straight dive
        //    from the route's end at the surface down to the point after it
        //    when the point is under the surface (`dive`).
        struct Plan
        {
            bool water{false};
            bool direct{false};
            bool ascend{false};
            bool dive{false};
        };

        inline Plan Choose(Facts const& f)
        {
            Plan p;
            if (!f.startBelow && !f.targetBelow)
                return p;
            p.water = true;
            p.direct = f.startSwims && (f.targetBelow || f.targetSwims);
            p.ascend = f.startBelow;
            p.dive = f.targetBelow;
            return p;
        }

        // A straight swim line's verdict: clear to its end, or as far as
        // `reached`, the last sample that passed. `n` samples are judged
        // in order, the line's end the last of them; `judge(clear, at)` says
        // whether the body passes from the last clear point to `at` (in the
        // water there, and nothing solid between). At least one sample.
        struct Line
        {
            bool clear{true};
            WbVec reached{};
            uint32_t judged{0};
        };

        template <class Judge>
        Line Walk(WbVec const& from, WbVec const& to, uint32_t n, Judge&& judge)
        {
            Line line;
            n = std::max<uint32_t>(n, 1);
            WbVec clear = from;
            for (uint32_t k = 1; k <= n; ++k)
            {
                float const t = float(k) / float(n);
                WbVec const at{ from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, from.z + (to.z - from.z) * t };
                ++line.judged;
                if (!judge(clear, at))
                {
                    line.clear = false;
                    line.reached = clear;
                    return line;
                }
                clear = at;
            }
            line.reached = to;
            return line;
        }
    }
}

#endif // MOD_WRATHBENCH_WBSWIM_H
