// Classic scripts expose these entry points to the browser and grid worker.
declare var parseDSL: typeof import("./parser.js").parseDSL;
declare var wongLiuSimulatedAnnealing: typeof import("./sa_optimized.js").wongLiuSimulatedAnnealing;
declare var optimizeGrid: typeof import("./grid_optimizer.js").optimizeGrid;
declare var gridResultToLayout: typeof import("./grid_optimizer.js").gridResultToLayout;
