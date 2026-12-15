const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist']
  });
  const page = await browser.newPage({
    viewport: { width: 412, height: 915 },
    deviceScaleFactor: 1
  });
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', error => pageErrors.push(error.stack || String(error)));
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  const report = { checks: {}, pageErrors, consoleErrors };
  fs.mkdirSync('artifacts', { recursive: true });
  try {
    const response = await page.goto(
      'http://127.0.0.1:4173/rivne-transport-simulator/?qa=1',
      { waitUntil: 'domcontentloaded', timeout: 90000 }
    );
    assert(response && response.ok(), 'Simulator page should return HTTP 200');

    await page.waitForFunction(
      () => typeof window.__trolleySimDebug === 'function',
      undefined,
      { timeout: 90000 }
    );
    await page.waitForTimeout(1600);
    const canvas = await page.evaluate(() => {
      const el = document.querySelector('#game-canvas');
      return {
        present: !!el,
        width: el?.width || 0,
        height: el?.height || 0,
        webgl: !!(el && (el.getContext('webgl2') || el.getContext('webgl')))
      };
    });
    assert(canvas.present && canvas.width > 0 && canvas.height > 0, '3D canvas must have a real render size');
    assert(canvas.webgl, 'WebGL context should be available');
    report.checks.pageAndWebGL = { pass: true, canvas };

    const initial = await page.evaluate(() => window.__trolleySimDebug());
    assert(initial.pedestrians > 0, 'Pedestrians should exist in the city');
    assert(initial.waitingPeople >= 10, 'People should be waiting at bus stops');
    assert(initial.passengersOnBoard >= 4, 'Passengers should be visible inside the trolleybus');
    assert(initial.cityBuildings >= 50, 'City buildings should be created');
    assert(initial.trafficVehicles >= 4, 'AI traffic should be created');
    assert.equal(initial.poles.length, 2, 'Two current collector poles should exist');
    assert.equal(initial.routeOptions[7], 'ПІВНІЧНЕ — БОЯРКА', 'Route 7 must show Pivnichne–Boyarka');
    assert.equal(initial.routeOptions[2], 'ЛЬОНОКОМБІНАТ — БОЯРКА', 'Route 2 must show Lenokom–Boyarka');
    assert.equal(initial.roundaboutCount, 2, 'Two circular junctions should be built');
    assert.equal(initial.roundaboutWireCount, 4, 'Each roundabout should have a paired curved overhead wire');
    assert.equal(initial.secondaryRoadCount, 2, 'Both parallel side avenues should be built');
    await page.locator('#start-route-2').click();
    assert.equal(await page.evaluate(() => window.__selectedRouteOnStart), 2,
      'Route 2 selector should activate Lenokom–Boiarka');
    await page.locator('#start-route-7').click();
    assert.equal(await page.evaluate(() => window.__selectedRouteOnStart), 7,
      'Route 7 selector should activate Pivnichne–Boiarka');
    report.checks.routeNetwork = {
      pass: true,
      route7: initial.routeOptions[7],
      route2: initial.routeOptions[2],
      roundabouts: initial.roundaboutCount,
      curvedWires: initial.roundaboutWireCount,
      secondaryRoads: initial.secondaryRoadCount
    };
    report.checks.cityAndPeople = {
      pass: true,
      pedestrians: initial.pedestrians,
      waitingPeople: initial.waitingPeople,
      passengersOnBoard: initial.passengersOnBoard,
      cityBuildings: initial.cityBuildings,
      trafficVehicles: initial.trafficVehicles
    };

    await page.screenshot({ path: 'artifacts/trolleybus-before-driving.png' });

    await page.locator('#btn-start-game').click();
    await page.waitForFunction(() => window.__trolleySimDebug().started, { timeout: 10000 });
    await page.keyboard.down('w');
    await page.waitForTimeout(4600);
    await page.keyboard.up('w');
    const beforeTurn = await page.evaluate(() => window.__trolleySimDebug());
    assert(beforeTurn.speed > 1.2, 'Throttle should accelerate the trolleybus before steering test');

    await page.keyboard.down('ArrowRight');
    await page.waitForTimeout(3600);
    await page.keyboard.up('ArrowRight');
    const afterRight = await page.evaluate(() => window.__trolleySimDebug());
    assert(afterRight.heading > beforeTurn.heading + 0.003,
      `RIGHT must turn the bus toward positive X; before=${beforeTurn.heading}, after=${afterRight.heading}, speed=${afterRight.speed}`);

    await page.keyboard.down('ArrowLeft');
    await page.waitForTimeout(4500);
    await page.keyboard.up('ArrowLeft');
    const afterLeft = await page.evaluate(() => window.__trolleySimDebug());
    assert(afterLeft.heading < afterRight.heading - 0.003,
      `LEFT must turn the bus toward negative X; right=${afterRight.heading}, left=${afterLeft.heading}, speed=${afterLeft.speed}`);
    report.checks.steering = {
      pass: true,
      before: beforeTurn.heading,
      afterRight: afterRight.heading,
      afterLeft: afterLeft.heading,
      speed: afterLeft.speed
    };

    await page.keyboard.down('s');
    await page.waitForTimeout(1100);
    await page.keyboard.up('s');
    const stopped = await page.evaluate(() => window.__trolleySimDebug());
    assert(Math.abs(stopped.speed) < 0.03, `Trolleybus must be stopped in neutral before handling poles (without selecting reverse); speed=${stopped.speed}`);

    await page.locator('#btn-poles').click();
    await page.waitForTimeout(2200);
    const lowered = await page.evaluate(() => window.__trolleySimDebug());
    report.checks.polesDownDebug = lowered;
    assert.equal(lowered.polesRaised, false, 'Pole switch should lower both poles');
    assert(lowered.poleRaiseAmt < 0.20, 'Poles should complete their lowering animation');
    for (const [i, pole] of lowered.poles.entries()) {
      assert(pole.scale > 0.98, `Pole ${i} should retain full mechanical length when folded`);
      assert(pole.tipLocal.z < -5.30 && pole.tipLocal.z > -5.95, `Pole ${i} collector shoe should rest at the rear roof cradle`);
      assert(pole.tipLocal.y > 3.20 && pole.tipLocal.y < 3.70, `Pole ${i} should lie on the roof supports; actual=${JSON.stringify(pole)}`);
    }
    report.checks.polesDown = {
      pass: true,
      raiseAmount: lowered.poleRaiseAmt,
      poles: lowered.poles
    };

    // Inspect the actual folded poles from the exterior rear three-quarter view.
    await page.locator('.cam-btn[data-cam="2"]').click();
    await page.waitForTimeout(700);
    await page.screenshot({ path: 'artifacts/trolleybus-poles-folded-exterior.png' });

    await page.locator('#btn-poles').click();
    await page.waitForTimeout(2600);
    const raised = await page.evaluate(() => window.__trolleySimDebug());
    report.checks.polesUpDebug = raised;
    assert.equal(raised.polesRaised, true, 'Pole switch should raise both poles');
    assert(raised.poleRaiseAmt > 0.90, 'Poles should complete the raising animation');
    for (const [i, pole] of raised.poles.entries()) {
      assert(pole.scale > 0.98, `Pole ${i} should extend to full working length`);
      assert(pole.tipWorld.y > 5.0 && pole.tipWorld.y < 6.1, `Pole ${i} collector shoe should reach overhead wire height; actual=${JSON.stringify(pole)}`);
    }
    report.checks.polesUp = {
      pass: true,
      raiseAmount: raised.poleRaiseAmt,
      poles: raised.poles
    };

    await page.screenshot({ path: 'artifacts/trolleybus-poles-raised-exterior.png' });

    // Exercise a 180-degree U-turn on the circular road, then exit onto the cross-street
    // and continue along a parallel avenue.
    await page.evaluate(() => window.__trolleySimTestSetPose(69.2, 560, 0, 5));
    const ringStart = await page.evaluate(() => window.__trolleySimDebug());
    await page.keyboard.down('ArrowLeft');
    await page.waitForTimeout(23000);
    await page.keyboard.up('ArrowLeft');
    const ringEnd = await page.evaluate(() => window.__trolleySimDebug());
    const ringReturnDistance = Math.hypot(ringEnd.x - ringStart.x, ringEnd.z - ringStart.z);
    report.checks.roundaboutDebug = {
      start: ringStart,
      end: ringEnd,
      returnDistance: ringReturnDistance
    };
    assert.equal(ringEnd.gameOver, false,
      `Roundabout drive unexpectedly ended the shift: ${JSON.stringify(ringEnd)}`);
    assert(ringEnd.heading < ringStart.heading - 3.0,
      `Roundabout must allow a proper U-turn (at least about 180 degrees); start=${ringStart.heading}, end=${ringEnd.heading}`);
    assert(ringReturnDistance > 20 && ringReturnDistance < 40,
      `Trolleybus should travel around the ring to its opposite half; distance=${ringReturnDistance}`);
    assert(ringEnd.roundaboutActive, 'Trolleybus should remain on the circular road during the circuit');
    assert(ringEnd.polesRaised && ringEnd.poles.every(p => p.tipWorld.y > 5.0 && p.tipWorld.y < 6.1),
      'Both collector shoes should stay at contact-wire height while following the curved wires');
    assert.equal(ringEnd.gameOver, false, 'Roundabout driving must not trigger main-road penalties');
    assert.equal(ringEnd.points, ringStart.points, 'Roundabout driving must not add false traffic fines');
    assert(ringEnd.oncomingTimer < 0.20, 'Roundabout must not accumulate oncoming-lane timer');
    report.checks.roundaboutCircuit = {
      pass: true,
      headingChange: ringEnd.heading - ringStart.heading,
      returnDistance: ringReturnDistance,
      poles: ringEnd.poles
    };

    // At the ring's east exit, turn onto the cross-street and keep both poles
    // collecting from the straight cross-street contact pair.
    await page.evaluate(() => window.__trolleySimTestSetPose(69.2, 560, Math.PI / 2, 5));
    const crossStreetStart = await page.evaluate(() => window.__trolleySimDebug());
    await page.waitForTimeout(8500);
    const crossStreetEnd = await page.evaluate(() => window.__trolleySimDebug());
    assert(crossStreetEnd.x > crossStreetStart.x + 10,
      `Trolleybus should leave the roundabout along the cross-street; start x=${crossStreetStart.x}, end x=${crossStreetEnd.x}`);
    assert.equal(crossStreetEnd.roundaboutActive, false,
      'Trolleybus should clear the roundabout and be on the cross-street');
    assert(Math.abs(crossStreetEnd.z - 560) < 1.2,
      `Trolleybus should stay on the cross-street centreline; z=${crossStreetEnd.z}`);
    assert(crossStreetEnd.polesRaised && crossStreetEnd.poles.every(p => p.tipWorld.y > 5.0 && p.tipWorld.y < 6.1),
      'Both poles should switch from curved roundabout wires to the straight cross-street wires');
    assert.equal(crossStreetEnd.gameOver, false, 'Cross-street exit must not trigger a main-road penalty');
    assert.equal(crossStreetEnd.points, crossStreetStart.points, 'Cross-street exit must not add false fines');
    report.checks.roundaboutExit = {
      pass: true,
      start: { x: crossStreetStart.x, z: crossStreetStart.z },
      end: { x: crossStreetEnd.x, z: crossStreetEnd.z },
      poles: crossStreetEnd.poles
    };

    await page.evaluate(() => window.__trolleySimTestSetPose(52, 580, 0, 5));
    const sideStreetStart = await page.evaluate(() => window.__trolleySimDebug());
    await page.waitForTimeout(8500);
    const sideStreetEnd = await page.evaluate(() => window.__trolleySimDebug());
    assert(Math.abs(sideStreetEnd.x - 52) < 1.6,
      `Trolleybus should stay centred on the parallel avenue; x=${sideStreetEnd.x}`);
    assert(sideStreetEnd.z > sideStreetStart.z + 10,
      `Trolleybus should continue along the other street; start z=${sideStreetStart.z}, end z=${sideStreetEnd.z}`);
    assert(sideStreetEnd.polesRaised && sideStreetEnd.poles.every(p => p.tipWorld.y > 5.0 && p.tipWorld.y < 6.1),
      'Poles should remain connected to the side-street wires');
    assert.equal(sideStreetEnd.gameOver, false, 'Side-avenue driving must not trigger main-road penalties');
    assert.equal(sideStreetEnd.points, sideStreetStart.points, 'Side-avenue driving must not add false traffic fines');
    assert(sideStreetEnd.oncomingTimer < 0.20, 'Side avenue must not accumulate oncoming-lane timer');
    report.checks.sideStreetDrive = {
      pass: true,
      start: { x: sideStreetStart.x, z: sideStreetStart.z },
      end: { x: sideStreetEnd.x, z: sideStreetEnd.z },
      poles: sideStreetEnd.poles
    };

    await page.waitForTimeout(650);
    const peopleAfter = await page.evaluate(() => window.__trolleySimDebug());
    assert(Number.isFinite(peopleAfter.pedestrianLegAngle), 'Pedestrian animation state should remain valid');
    assert.equal(pageErrors.length, 0, 'No uncaught JavaScript errors should occur');
    report.checks.runtime = { pass: true, pageErrors: pageErrors.length };
    report.finalState = peopleAfter;
    fs.writeFileSync('artifacts/smoke-result.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    report.failure = error.stack || String(error);
    try {
      await page.screenshot({ path: 'artifacts/trolleybus-failure.png', fullPage: false });
    } catch (_) {}
    fs.mkdirSync('artifacts', { recursive: true });
    fs.writeFileSync('artifacts/smoke-result.json', JSON.stringify(report, null, 2));
    console.error(JSON.stringify(report, null, 2));
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch(() => process.exit(1));
