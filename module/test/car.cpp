/*
 * This file is part of mod-wrathbench, an AzerothCore module.
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 Mark Beukers
 * Licensed under the MIT License; see LICENSE in the module's root.
 */

// How far a character is from a transport's car, run without an AzerothCore
// tree: WbCar.h includes nothing of the core's. Built and run by
// scripts/module-route.test.ts; not part of the module (AzerothCore compiles
// src/ only). Prints one line per failed check and exits with their count.

#include "WbCar.h"

#include <cmath>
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

static bool Near(float a, float b)
{
    return std::fabs(a - b) < 0.01f;
}

int main()
{
    // Inside the box, on an edge, past an edge, past a corner.
    Check(Near(Car::Dist2dToBox(5.0f, 5.0f, 0.0f, 0.0f, 10.0f, 10.0f), 0.0f), "a point inside the box is 0 from it");
    Check(Near(Car::Dist2dToBox(10.0f, 3.0f, 0.0f, 0.0f, 10.0f, 10.0f), 0.0f), "a point on its edge is 0 from it");
    Check(Near(Car::Dist2dToBox(13.0f, 3.0f, 0.0f, 0.0f, 10.0f, 10.0f), 3.0f), "past one edge, the distance to that edge");
    Check(Near(Car::Dist2dToBox(-3.0f, 14.0f, 0.0f, 0.0f, 10.0f, 10.0f), 5.0f), "past a corner, the distance to the corner");

    // A lift anchored at its instance WMO's origin, (0.5, -1.4), its model's
    // bounds around the deck ~250y away (shaped like The Mechanar's; the
    // numbers are invented). A character beside the deck is far outside a
    // 170y visibility range of the anchor and well inside it of the car.
    float const range = 170.0f;
    float const anchorDist = std::hypot(242.0f - 0.5f, 52.0f - -1.4f);
    Check(anchorDist > range, "the anchor is out of range of a character at the deck");
    Check(Car::Dist2dToBox(242.0f, 52.0f, 245.0f, 44.0f, 263.0f, 60.0f) <= range, "the car is in range of a character at the deck");
    Check(Near(Car::Dist2dToBox(242.0f, 52.0f, 245.0f, 44.0f, 263.0f, 60.0f), 3.0f), "3y from the deck's near edge");

    // A ship's bounds surround its anchor: the box is never farther than the
    // anchor, so a car in range by its position stays in range.
    float const shipBoxDist = Car::Dist2dToBox(100.0f, 0.0f, -20.0f, -6.0f, 20.0f, 6.0f);
    Check(shipBoxDist <= 100.0f && Near(shipBoxDist, 80.0f), "a ship's box is nearer than its centred anchor");

    if (failures == 0)
        std::printf("ok\n");
    return failures;
}
