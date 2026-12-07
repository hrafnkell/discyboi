// discyboi v4: solder paste stencil jig for one board and a frameless 80 x 80 mm stencil.
//
// The board drops into a pocket as deep as it is thick, so its top is flush with the plate and
// the stencil lies flat over the board and the plate around it. A groove marks where the stencil
// goes; line the apertures up with the pads by eye, then tape one edge of the stencil down as a
// hinge so it can be flipped up and lowered back into the same place for the next board.
// Push the board out from underneath through the hole in the middle.
//
// Looking down on the jig, the board's flat edge (module and antenna) points to +y: the KiCad
// top view, the same way round as the stencil's pattern. Print flat, pocket up, at 0.2 mm layers
// (the pocket depth then lands on a layer boundary). PLA is fine.

/* [Board] */
pcb_t = 1.0;            // board thickness you ordered: the pocket depth
pcb_r = 17.0;           // Ø34 mm
pcb_flat = 10.2;        // flat edge, distance from centre (+y)
clr = 0.15;             // radial clearance; printed holes come out a little small

/* [Stencil] */
stencil = 80;           // frameless stencil, square
mark = true;            // groove marking the stencil's outline

/* [Plate] */
size = 90;              // square plate; 5 mm around the stencil for tape
plate_t = 4.0;
push_d = 10;            // push-out hole under the board's centre
corner_r = 3;

$fn = 128;

module board2d(grow = 0) {
    intersection() {
        circle(r = pcb_r + grow);
        translate([-50, -50]) square([100, 50 + pcb_flat + grow]);
    }
}

difference() {
    linear_extrude(plate_t)
        offset(r = corner_r) offset(delta = -corner_r) square(size, center = true);
    // board pocket, top flush with the plate
    translate([0, 0, plate_t - pcb_t]) linear_extrude(pcb_t + 1) board2d(clr);
    // push-out hole
    translate([0, 0, -1]) cylinder(d = push_d, h = plate_t + 2);
    // stencil outline: a 0.6 mm wide, 0.4 mm deep groove just outside the stencil's edge
    if (mark)
        translate([0, 0, plate_t - 0.4]) linear_extrude(1)
            difference() {
                square(stencil + 0.4 + 1.2, center = true);
                square(stencil + 0.4, center = true);
            }
}
