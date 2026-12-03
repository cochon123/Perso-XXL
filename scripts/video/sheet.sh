#!/bin/bash
# Review helper: sheet.sh video out.png t1 t2 ... -> contact sheet (2 columns, 800px tiles, timestamp burned in)
v=$1; out=$2; shift 2
args=(); fl=""; i=0
for t in "$@"; do args+=(-ss "$t" -i "$v"); fl+="[$i:v]scale=800:-1,drawtext=text='$t s':x=10:y=10:fontsize=28:fontcolor=yellow:box=1:boxcolor=black@0.6[v$i];"; i=$((i+1)); done
inputs=""; for ((k=0;k<i;k++)); do inputs+="[v$k]"; done
layout=""; for ((k=0;k<i;k++)); do layout+="$(( (k%2)*800 ))_$(( (k/2)*450 ))|"; done
ffmpeg -v error -y "${args[@]}" -filter_complex "${fl}${inputs}xstack=inputs=$i:layout=${layout%|}" -frames:v 1 "$out"
