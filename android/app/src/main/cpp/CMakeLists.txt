cmake_minimum_required(VERSION 3.18)
project(stusendmp3 C)
file(GLOB LAME ${CMAKE_SOURCE_DIR}/lame/*.c)
add_library(stusendmp3 SHARED mp3.c ${LAME})
target_include_directories(stusendmp3 PRIVATE ${CMAKE_SOURCE_DIR} ${CMAKE_SOURCE_DIR}/lame)
target_compile_definitions(stusendmp3 PRIVATE HAVE_CONFIG_H)
target_compile_options(stusendmp3 PRIVATE -O2 -w)
# newer phones can use bigger memory pages, and need this
target_link_options(stusendmp3 PRIVATE -Wl,-z,max-page-size=16384)
