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
// surface swimmer is held at, which route points are crossed at the surface
// and where the walker holds the body over them, which legs a ground move
// through water takes and which leg's refusal it answers with, how far a
// straight swim line is clear, and which crossings a move to ground the mesh
// does not link tries and how its legs join. The module reads the world (the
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
#include <unordered_set>
#include <vector>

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
        // How near its end in 3D a route that ends under the surface arrives
        // (TickMover), and how near the point asked for the walk to it must
        // end to be taken (`walk`).
        inline constexpr float ARRIVE_YARDS = 2.5f;
        // How finely a straight swim line is judged: one liquid read and
        // one line-of-sight query per this many yards, as a flown line is.
        inline constexpr float SAMPLE_YARDS = 4.0f;
        // The bed of water over a hole in the terrain, which the server's
        // grid read gives none: bottomless to the swim test, so only line of
        // sight stops a line there.
        inline constexpr float NO_BED = -std::numeric_limits<float>::infinity();
        // A walkable surface more than this above the water is a pier, a dock
        // or a bridge, not the water: nobody swims on planks. The mesh's own
        // water polygons lie on the surface within a voxel or two.
        inline constexpr float SURFACE_TOLERANCE = 1.0f;
        // How far under the terrain a route point is still taken as on it
        // (ReadZ). The server reads a body's water from the floor nearest
        // under it (Map::GetFullTerrainStatusForPosition): a point a few
        // tenths under a lake bed with a cave's model under that has the cave
        // for its floor and the cave's water, not the lake. A route point is
        // the ground's, and the mesh it came from is the ground within half a
        // yard (its voxels), so one that close under the terrain is read on
        // it.
        inline constexpr float GROUND_BAND = 0.5f;

        // The server's liquid read at a point, as it reads a unit's
        // (Map::GetFullTerrainStatusForPosition): `valid` when it found liquid
        // with its surface (`level`) over its bed (`bed`, the floor it was
        // read from, the ground or a WMO floor under it, or NO_BED over a
        // hole in the terrain). Nothing else of the read is judged.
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

        // The z a route point's water is read at: on the terrain (`ground`,
        // the grid's height at the point; NaN or lower than any z where it
        // has none) when the point is under it by no more than GROUND_BAND,
        // else the point's own.
        inline float ReadZ(float z, float ground)
        {
            return z < ground && ground - z <= GROUND_BAND ? ground : z;
        }

        // A route point a swimmer crosses at the surface (OntoWater): the
        // server reads it in water deep enough to swim, and the point is
        // under that water's surface. Over a hole in the terrain (no bed)
        // only where the water over the point is open to the surface
        // (`open`, the caller's line of sight up to the hold), so a floor
        // roofed under the water, a drain's bottom, stays where it is; a
        // floor with a bed is the read's own to judge, which takes the water
        // of the floor nearest under the point (a lake's for its bed, none or
        // a cave's own for a cave under it). `open` is asked only for a point
        // over a hole.
        template <class Open>
        bool Surfaced(Liquid const& l, float z, float height, Open&& open)
        {
            if (!Deep(l, height) || z >= l.level)
                return false;
            return l.bed != NO_BED || open();
        }

        // Where a client's character is over a route point at `meshZ` (the
        // walker, each step): swimming at the hold under the surface where the
        // water is deep enough to swim, wading on the bed where it is not,
        // else where the route puts it. A walkable surface more than
        // SURFACE_TOLERANCE over the water is a deck, not the water. Over a
        // hole in the terrain (no bed) the body swims at the hold only where
        // the route is at the surface (Surfaced lifted it there), and is
        // otherwise where the route puts it: the floor of a drain under a
        // roof is walked as the route has it, as before.
        struct Pose
        {
            bool swimming{false};
            float z{0.0f};
        };

        inline Pose PoseAt(Liquid const& l, float meshZ, float height)
        {
            Pose p;
            p.z = meshZ;
            if (!l.valid || meshZ > l.level + SURFACE_TOLERANCE)
                return p;
            if (l.bed == NO_BED)
            {
                if (meshZ >= HoldZ(l, height) - BELOW_MARGIN)
                {
                    p.swimming = true;
                    p.z = HoldZ(l, height);
                }
                return p;
            }
            if (Deep(l, height))
            {
                p.swimming = true;
                p.z = HoldZ(l, height);
            }
            else if (l.bed < meshZ)
                p.z = l.bed;
            return p;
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
        //  - `walk`: between water under the surface and dry land, the mesh's
        //    route from where the body is to the point itself, when it takes
        //    the body nowhere the water lifts to the surface (the caller's to
        //    judge): a swimmer at the bottom of a drain walks out along its
        //    floor into the dry tunnel past it, as a client's does, rather than
        //    up through the drain's roof, and back in the same way;
        //  - else the mesh's route between two surface points, with the
        //    straight swim up to the surface over the start before it when
        //    the body is under the surface (`ascend`), and the straight dive
        //    from the route's end at the surface down to the point after it
        //    when the point is under the surface (`dive`).
        struct Plan
        {
            bool water{false};
            bool direct{false};
            bool walk{false};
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
            p.walk = (f.startBelow && !f.targetBelow && !f.targetSwims) || (!f.startSwims && f.targetBelow);
            p.ascend = f.startBelow;
            p.dive = f.targetBelow;
            return p;
        }

        // A surface swim the mesh refused: the body swims where it is and
        // the point is in water deep enough to swim, neither under the
        // surface (Choose gives it the mesh's route), and the mesh has no
        // route to the point (`meshRefused`: its water is pieces with no link
        // between them, so it refuses the move, or, when the point's piece is
        // a closed island, ends the walk at the nearest mesh the start
        // reaches instead). Then the body swims across (Cross), from where it
        // is to the surface hold over the point; the mesh's answer stands
        // when no line is clear. Blackfathom's flooded temple: a swimmer 17
        // yards from the next piece of its pool was refused the route its own
        // water had.
        inline bool Across(Facts const& f, bool meshRefused)
        {
            return meshRefused && f.startSwims && f.targetSwims && !f.startBelow && !f.targetBelow;
        }

        // Which leg's refusal a move through water answers with when none of
        // its legs carries it. The direct line, when it was tried: it was
        // aimed at the point from where the body is, so its last clear point
        // is one the caller reaches by moving there, and from there it goes on
        // in straight legs. A later leg's (the swim up, the mesh's route, the
        // dive) starts somewhere the caller never asked about. Else the leg
        // that failed. Except an `offer`: a refusal the caller acts on as it
        // stands, wherever it began (the mesh's ledge to fall from, which
        // force takes; a door shut across the route, which opens), which is
        // the failed leg's own.
        enum class Leg
        {
            Direct,
            Ascend,
            Mesh,
            Dive,
        };

        inline Leg Answer(bool triedDirect, Leg failed, bool offer = false)
        {
            return triedDirect && !offer ? Leg::Direct : failed;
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

        // The depth a crossing goes under at when something stands across
        // its surface line (Cross): midway between the lower of the two
        // surface holds and the higher of the two beds, as clear of what
        // hangs into the water as of what rises from its floor, and never
        // deeper under the hold than a body's height and BELOW_MARGIN. Not
        // under the hold at all where the water has no room under it.
        inline float UnderZ(Liquid const& a, Liquid const& b, float height)
        {
            float const hold = std::min(HoldZ(a, height), HoldZ(b, height));
            float const room = std::max(hold - std::max(a.bed, b.bed), 0.0f);
            return hold - std::min(room * 0.5f, height + BELOW_MARGIN);
        }

        // A swim across between two points at the surface, as a client's
        // swimmer makes it: the straight line (`line`, its verdict) when it
        // is clear; else under what stands across it, straight down where
        // the body is to `underZ` (`down`), across at that depth to under
        // the point (`over`), and straight up to it, every leg judged by
        // `plan(from, to)` as the line was. Blackfathom's flooded temple: a
        // slab lies on its pool with its lip in the water, where the line at
        // the surface hold ends against it at mid-body and the same line
        // half a yard lower is open water. Not clear when a leg is not, or
        // when `underZ` is not under both ends; `line` is then the surface
        // line's refusal, the one aimed at the point from where the body is.
        struct Crossing
        {
            bool clear{false};
            bool under{false};
            WbVec down{};
            WbVec over{};
            Line line{};
            uint32_t judged{0};
        };

        template <class Plan>
        Crossing Cross(WbVec const& from, WbVec const& to, float underZ, Plan&& plan)
        {
            Crossing c;
            c.line = plan(from, to);
            c.judged = c.line.judged;
            if (c.line.clear)
            {
                c.clear = true;
                return c;
            }
            if (!(underZ < std::min(from.z, to.z)))
                return c;
            c.down = { from.x, from.y, underZ };
            c.over = { to.x, to.y, underZ };
            WbVec const legs[4] = { from, c.down, c.over, to };
            for (int i = 0; i < 3; ++i)
            {
                Line const leg = plan(legs[i], legs[i + 1]);
                c.judged += leg.judged;
                if (!leg.clear)
                    return c;
            }
            c.clear = true;
            c.under = true;
            return c;
        }

        // A crossing to ground the mesh does not link to the start's
        // (Bridge): the mesh refused the move (`meshRefused`, path_incomplete)
        // because the point's polygon lies on a closed island of it the start
        // cannot reach (`targetOnIsland`), and the body is not under the
        // surface, where the legs above already plan. Then a client's
        // character walks into the water on its own side, swims across
        // (Cross) to the island's water, climbs out and walks on to the
        // point. Blackfathom's coast: the instance portal's ground and the
        // temple pool's far side are one piece of mesh, the coast and the
        // pool's near side another, a slab lying on the pool between them.
        // Who may cross is this predicate alone: a water-walking body (every
        // ghost) is swum as every swimmer is, the walker's known gap
        // (PROTOCOL.md, "Water walking is kept but not lived").
        inline bool Bridges(bool meshRefused, bool targetOnIsland, bool startBelow)
        {
            return meshRefused && targetOnIsland && !startBelow;
        }

        // One way across for Bridge: a point in water on the start's side
        // (`near`) and the nearest point of the island's water to it
        // (`far`), `yards` apart across.
        struct Shore
        {
            WbVec near{};
            WbVec far{};
            float yards{0.0f};
        };

        // The crossings Bridge tries, shortest first, at most `max` of them:
        // a pair within `apart` yards of one already kept at both ends is the
        // same crossing again and is not tried twice.
        inline std::vector<Shore> Shortest(std::vector<Shore> shores, size_t max, float apart)
        {
            std::stable_sort(shores.begin(), shores.end(), [](Shore const& a, Shore const& b) { return a.yards < b.yards; });
            auto close = [apart](WbVec const& a, WbVec const& b) {
                return (a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y) <= apart * apart;
            };
            std::vector<Shore> kept;
            for (Shore const& s : shores)
            {
                if (kept.size() >= max)
                    break;
                bool same = false;
                for (Shore const& k : kept)
                    same = same || (close(s.near, k.near) && close(s.far, k.far));
                if (!same)
                    kept.push_back(s);
            }
            return kept;
        }

        // The water on the start's side across from one of the island's water
        // polygons (Bridge's pairing): the nearest water of the mesh that is
        // not barred (`nearest(barred, &ref)`; the island's own polygons are
        // barred from the start), stepped past every third island it lies on
        // (`island(ref, closed, open)`: true, with the island's polygons in
        // `closed`, when `ref` is on a closed piece the start cannot reach;
        // else false, with any polygons it found as reachable as `ref` in
        // `open`), past at most
        // `maxIslands` of them (0: the nearest alone). Where a slab or an
        // arch stands over the water the mesh can leave slivers of water
        // under its edge, each a closed piece of its own, nearer every
        // polygon of the island's water than the start's own side is; taking
        // the nearest alone, every pairing ends on one.
        // A third island stepped past stays barred for the rest of the search
        // (`barred` grows), so each is flooded once, and a polygon found
        // reachable (`reached` grows) is not flooded again. `spent()` is read before
        // each flood. `stepped` counts the third islands found.
        enum class Pairing { Found, None, Spent };

        template <class Ref, class Nearest, class Island, class Spent>
        Pairing NearestAcross(Nearest&& nearest, Island&& island, Spent&& spent, std::unordered_set<Ref>& barred,
            std::unordered_set<Ref>& reached, uint32_t maxIslands, Ref* out, uint32_t* stepped)
        {
            for (uint32_t round = 0; round <= maxIslands; ++round)
            {
                Ref ref{};
                if (!nearest(static_cast<std::unordered_set<Ref> const&>(barred), &ref))
                    return Pairing::None;
                if (reached.count(ref))
                {
                    *out = ref;
                    return Pairing::Found;
                }
                if (spent())
                    return Pairing::Spent;
                std::vector<Ref> closed, open;
                if (!island(ref, closed, open))
                {
                    reached.insert(open.begin(), open.end());
                    reached.insert(ref);
                    *out = ref;
                    return Pairing::Found;
                }
                barred.insert(closed.begin(), closed.end());
                barred.insert(ref);
                ++*stepped;
            }
            return Pairing::None;
        }

        // One search's crossings tried in turn (Bridge): each crossing's
        // `stages` judged in order, cheapest first, by `stage(i, k)`, which
        // answers null when crossing i passes stage k and else why it does
        // not; the first crossing that passes them all is taken. The search's
        // time budget (`spent()`) is read before every stage, and once it is
        // spent the search ends there, `budget` its reason, whatever is left.
        struct Attempt
        {
            int taken{-1};                   // the crossing taken, or -1
            char const* reason{"no_shore"};  // why none was: the last refusal, or `budget`
            uint32_t tried{0};
            bool spent{false};
        };

        template <class Spent, class Stage>
        Attempt TryShores(size_t count, uint32_t stages, Spent&& spent, Stage&& stage)
        {
            Attempt a;
            for (size_t i = 0; i < count; ++i)
            {
                ++a.tried;
                bool passed = true;
                for (uint32_t k = 0; k < stages && passed; ++k)
                {
                    if (spent())
                    {
                        a.reason = "budget";
                        a.spent = true;
                        return a;
                    }
                    if (char const* why = stage(i, k))
                    {
                        a.reason = why;
                        passed = false;
                    }
                }
                if (passed)
                {
                    a.taken = int(i);
                    a.reason = "";
                    return a;
                }
            }
            return a;
        }

        // What a search that found no crossing depends on (Bridge's misses):
        // the map, the start's polygon, the point's polygon (0 when no
        // crossing got as far as the walk on to it, so the miss is the
        // island's for any point on it) and the island's least one, the body's collision height in centimetres (a mount or a
        // form changes which water is deep enough to swim and which lines are
        // clear) and whether ledges were walked (`force`).
        struct MissKey
        {
            uint32_t map{0};
            uint64_t start{0};
            uint64_t end{0};
            uint64_t island{0};
            int32_t heightCm{0};
            bool force{false};

            bool operator==(MissKey const& o) const
            {
                return map == o.map && start == o.start && end == o.end && island == o.island && heightCm == o.heightCm
                    && force == o.force;
            }
        };

        // The searches that found no crossing, so the same move asked again
        // (a grid of probes) does not search again: at most CAP of them, each
        // for LIFE_MS, the oldest replaced first. A lookup on another map
        // than an entry's drops the entry: a map change clears them.
        struct Misses
        {
            static constexpr size_t CAP = 8;
            static constexpr int64_t LIFE_MS = 30000;
            struct Entry
            {
                MissKey key;
                int64_t until{0};
            };
            std::vector<Entry> entries;

            bool Known(MissKey const& k, int64_t nowMs)
            {
                entries.erase(std::remove_if(entries.begin(), entries.end(),
                    [&](Entry const& e) { return e.until <= nowMs || e.key.map != k.map; }), entries.end());
                return std::any_of(entries.begin(), entries.end(), [&](Entry const& e) { return e.key == k; });
            }

            void Remember(MissKey const& k, int64_t nowMs)
            {
                entries.erase(std::remove_if(entries.begin(), entries.end(), [&](Entry const& e) { return e.key == k; }),
                    entries.end());
                if (entries.size() >= CAP)
                    entries.erase(std::min_element(entries.begin(), entries.end(),
                        [](Entry const& a, Entry const& b) { return a.until < b.until; }));
                entries.push_back(Entry{ k, nowMs + LIFE_MS });
            }
        };

        // A route of several legs as one (Bridge): `more` appended to
        // `points`, its segments' swim flags (`moreSegs`, none meaning all
        // walked) to `segs`, so `segs` keeps one flag per segment. A leg that
        // begins where the route ends (within a few hundredths) starts from
        // that point; one that does not is joined by a segment flagged
        // `joint`.
        inline void Join(std::vector<WbVec>& points, std::vector<uint8_t>& segs, std::vector<WbVec> const& more,
            std::vector<uint8_t> const& moreSegs, uint8_t joint)
        {
            if (more.empty())
                return;
            size_t from = 0;
            if (!points.empty())
            {
                WbVec const& end = points.back();
                WbVec const& start = more.front();
                float const dx = start.x - end.x, dy = start.y - end.y, dz = start.z - end.z;
                if (dx * dx + dy * dy + dz * dz <= 0.05f * 0.05f)
                    from = 1;
                else
                    segs.push_back(joint);
            }
            for (size_t i = from; i < more.size(); ++i)
            {
                points.push_back(more[i]);
                if (i > 0)
                    segs.push_back(i - 1 < moreSegs.size() ? moreSegs[i - 1] : 0);
            }
        }
    }
}

#endif // MOD_WRATHBENCH_WBSWIM_H
