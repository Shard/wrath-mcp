/*
 * This file is part of mod-wrathbench, an AzerothCore module.
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 Mark Beukers
 * Licensed under the MIT License; see LICENSE in the module's root.
 */

// How far a character is from a transport's car (PROTOCOL.md,
// `WB_TRANSPORT_PROGRESS`), as arithmetic with no core type in it, so it can
// be compiled and run without an AzerothCore tree (module/test/car.cpp). The
// module reads the box the core keeps around the car's model and hands the
// numbers in.

#ifndef MOD_WRATHBENCH_WBCAR_H
#define MOD_WRATHBENCH_WBCAR_H

#include <cmath>

namespace WrathBench
{
    namespace Car
    {
        // The distance across the ground from (px, py) to the box
        // [lowX, highX] x [lowY, highY]: 0 inside it, else to its nearest
        // edge or corner. A car's range is measured to its model's
        // world-space bounds, not to its position, because a car's position
        // is its model's anchor and the anchor need not be on the car: a
        // lift modelled as a doodad of its instance's WMO is anchored at the
        // WMO's origin (The Mechanar's at (0.5, -1.4), its deck near
        // (254, 52)), and only its z animates.
        inline float Dist2dToBox(float px, float py, float lowX, float lowY, float highX, float highY)
        {
            float const dx = px < lowX ? lowX - px : (px > highX ? px - highX : 0.0f);
            float const dy = py < lowY ? lowY - py : (py > highY ? py - highY : 0.0f);
            return std::sqrt(dx * dx + dy * dy);
        }
    }
}

#endif // MOD_WRATHBENCH_WBCAR_H
