#!/usr/bin/env bash
# Cost of one UDP send (internal/fastudp BenchmarkParallelSend), static test binary built
# with GOOS=linux GOARCH=amd64 from the repo commit named in the README.
# cpu=1: one goroutine, so ns/op is the cost of one send; cpu=4: four goroutines on one socket.
out=${1:?}
cd /mnt/cache/appdata/mnema-bench
./fastudp.test -test.run '^$' -test.bench 'ParallelSend' -test.benchmem -test.benchtime 3s -test.count 10 -test.cpu 1,2,4 | tee "$out"
